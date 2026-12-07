import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import worker, { __test } from "../src/worker.js";
import { crearBaseConMigraciones } from "./helpers/sqlite_d1.js";

function d1(db) {
  const statement = (sql) => {
    let values = [];
    const prepared = {
      sql,
      bind(...args) { values = args; prepared.values = values; return prepared; },
      first: async () => db.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...values) }),
      run: async () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...values).changes) } }),
      values,
    };
    return prepared;
  };
  return {
    prepare: statement,
    async batch(statements) {
      db.exec("BEGIN");
      try {
        for (const item of statements) db.prepare(item.sql).run(...(item.values ?? []));
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return statements.map(() => ({ success: true }));
    },
  };
}

async function setup() {
  const db = crearBaseConMigraciones();
  db.exec(`
    INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) VALUES ('adm', 'adm', 'Admin', 'admin', 's', 'h'), ('caj', 'caj', 'Caja', 'cashier', 's', 'h');
    INSERT INTO categories (id, name) VALUES ('cuadernos', 'Cuadernos'), ('arte', 'Arte');
    INSERT INTO products (id, sku, name, price_clp, stock, cost_price_clp, category_id) VALUES
      ('p1', 'PRE-001', 'Cuaderno grande', 1500, 5, 1000, 'cuadernos'),
      ('p2', 'PRE-002', 'Cuaderno chico', 500, 5, 0, 'cuadernos'),
      ('p3', 'PRE-004', 'Tijera', 1200, 5, 800, 'arte'),
      ('p4', 'PRE-005', 'Sin costo', 900, 5, NULL, 'cuadernos');
    INSERT INTO suppliers (id, name) VALUES ('sup1', 'Distribuidora Uno');
    UPDATE products SET minimum_stock = 6, supplier_id = 'sup1' WHERE id = 'p1';
  `);
  const tokens = {};
  for (const [staffId, token] of [["adm", "admin-price-token-0123456789012345678901"], ["caj", "cashier-price-token-012345678901234567890"]]) {
    db.prepare("INSERT INTO sessions (token_hash, staff_id, expires_at) VALUES (?, ?, ?)").run(await __test.sha256(token), staffId, Math.floor(Date.now() / 1000) + 3600);
    tokens[staffId] = token;
  }
  const media = new Map();
  const env = { DB: d1(db), MEDIA: { put: async (k, v) => media.set(k, v), delete: async (k) => media.delete(k) } };
  const call = (path, body, who = "adm", method = "POST") => worker.fetch(new Request(`https://pos.example${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { db, env, call, media, tokens };
}


const sell = (call, items, extra = {}, who = "adm") => call("/api/sales", {
  request_id: crypto.randomUUID(),
  items,
  pagos: [{ medio: "efectivo", monto: 999999 }],
  ...extra,
}, who);

test("clientes: crear con RUT válido, rechazar RUT inválido o repetido, buscar y asociar a una venta", async () => {
  const { db, call } = await setup();
  assert.equal((await call("/api/customers", { name: "Colegio Las Rastras", rut: "12.345.678-9" }, "caj")).status, 400, "dígito verificador malo");
  const created = await call("/api/customers", { name: "Colegio Las Rastras", rut: "12.345.678-5", business_name: "Fundación Las Rastras", activity: "Educación", address: "Talca" }, "caj");
  assert.equal(created.status, 201);
  const customer = await created.json();
  assert.equal(customer.rut, "12345678-5");
  assert.equal((await call("/api/customers", { name: "Otro", rut: "12345678-5" })).status, 409);
  const found = await (await call("/api/customers?q=rastras", null, "caj", "GET")).json();
  assert.deepEqual(found.results.map((c) => c.id), [customer.id]);
  assert.equal((await call(`/api/customers/${customer.id}`, { name: "x" }, "caj", "PATCH")).status, 403, "caja no edita");

  const sale = await sell(call, [{ product_id: "p3", quantity: 1 }], { cliente_id: customer.id });
  const body = await sale.json();
  assert.equal(sale.status, 201, JSON.stringify(body));
  assert.equal(body.customer_name, "Colegio Las Rastras");
  assert.equal((await sell(call, [{ product_id: "p3", quantity: 1 }], { cliente_id: "no-existe" })).status, 400);
  const detail = await (await call(`/api/customers/${customer.id}`, null, "adm", "GET")).json();
  assert.equal(detail.sales.length, 1);
  assert.equal(detail.top_products[0].name, "Tijera");
});

test("apertura y arqueo: efectivo esperado = fondo + efectivo de ventas − devoluciones en efectivo", async () => {
  const { call } = await setup();
  assert.equal((await call("/api/cash/open", { fondo_inicial: 20000 }, "caj")).status, 201);
  assert.equal((await call("/api/cash/open", { fondo_inicial: 1 }, "caj")).status, 409, "caja no reescribe la apertura");
  const sale = await (await sell(call, [{ product_id: "p1", quantity: 2 }])).json();
  const returned = await call(`/api/sales/${sale.id}/returns`, { request_id: crypto.randomUUID(), items: [{ product_id: "p1", quantity: 1 }], motivo: "Cambio", medio_reembolso: "efectivo" });
  assert.equal(returned.status, 201);
  const status = await (await call("/api/cash/status", null, "adm", "GET")).json();
  assert.equal(status.fondo_inicial, 20000);
  assert.equal(status.efectivo_ventas, 3000);
  assert.equal(status.devoluciones_efectivo, 1500);
  assert.equal(status.efectivo_esperado, 21500);
  const cashierView = await (await call("/api/cash/status", null, "caj", "GET")).json();
  assert.equal(cashierView.efectivo_esperado, undefined, "caja no ve los montos esperados");
  const close = await (await call("/api/reports/close", { efectivo_contado: 21000 })).json();
  assert.equal(close.caja.diferencia, -500);
});

test("devolución parcial: repone stock, monto proporcional, no deja devolver de más y bloquea anular", async () => {
  const { db, call } = await setup();
  const sale = await (await sell(call, [{ product_id: "p1", quantity: 3 }])).json();
  assert.equal(db.prepare("SELECT stock FROM products WHERE id = 'p1'").get().stock, 2);
  const noAuth = await call(`/api/sales/${sale.id}/returns`, { request_id: crypto.randomUUID(), items: [{ product_id: "p1", quantity: 1 }], motivo: "x" }, "caj");
  assert.equal(noAuth.status, 404, "caja solo ve sus ventas: esta la hizo administración");
  const key = crypto.randomUUID();
  const first = await call(`/api/sales/${sale.id}/returns`, { request_id: key, items: [{ product_id: "p1", quantity: 2 }], motivo: "Sobraban" });
  assert.equal(first.status, 201);
  const again = await call(`/api/sales/${sale.id}/returns`, { request_id: key, items: [{ product_id: "p1", quantity: 2 }], motivo: "Sobraban" });
  assert.equal((await again.json()).idempotent, true, "reintento con la misma clave no duplica");
  assert.equal(db.prepare("SELECT stock FROM products WHERE id = 'p1'").get().stock, 4);
  assert.equal((await call(`/api/sales/${sale.id}/returns`, { request_id: crypto.randomUUID(), items: [{ product_id: "p1", quantity: 2 }], motivo: "x" })).status, 409);
  const last = await (await call(`/api/sales/${sale.id}/returns`, { request_id: crypto.randomUUID(), items: [{ product_id: "p1", quantity: 1 }], motivo: "x" })).json();
  assert.equal(last.returned_total, 4500, "devolver todo suma exactamente el total de la línea");
  assert.equal((await call(`/api/sales/${sale.id}/void`, { motivo: "x" })).status, 409, "con devoluciones no se anula completa");
  assert.throws(() => db.prepare("INSERT INTO sale_return_items (return_id, sale_id, product_id, quantity, amount_clp) VALUES (1, ?, 'p1', 1, 0)").run(sale.id), /return_exceeds_sold/);
  const report = await (await call("/api/reports/sales", null, "adm", "GET")).json();
  assert.equal(report.metrics.returns_total, 4500);
});

test("devolución desde caja requiere clave de administración", async () => {
  const { db, call } = await setup();
  const sale = await (await sell(call, [{ product_id: "p3", quantity: 2 }], {}, "caj")).json();
  const denied = await call(`/api/sales/${sale.id}/returns`, { request_id: crypto.randomUUID(), items: [{ product_id: "p3", quantity: 1 }], motivo: "x" }, "caj");
  assert.equal(denied.status, 403);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sale_returns").get().n, 0);
});

test("reposición: agrupa por proveedor y sugiere llegar al doble del mínimo", async () => {
  const { call } = await setup();
  const data = await (await call("/api/restock", null, "adm", "GET")).json();
  assert.equal(data.groups[0].supplier, "Distribuidora Uno");
  assert.equal(data.groups[0].products[0].suggested, 7, "stock 5, mínimo 6 → llegar a 12");
  assert.equal((await call("/api/restock", null, "caj", "GET")).status, 403);
  const file = await call("/api/restock/export.xlsx", null, "adm", "GET");
  assert.equal(file.status, 200);
  assert.match(file.headers.get("content-type"), /spreadsheetml/);
});

test("fotos de producto: sube a R2, se ve en la búsqueda, solo admin y la limpieza de huérfanos no la borra", async () => {
  const { db, env, media, tokens, call } = await setup();
  env.MEDIA.list = async () => ({ objects: [...media.keys()].map((key) => ({ key, uploaded: new Date(0) })), truncated: false });
  const put = (who, file) => {
    const form = new FormData();
    form.append("imagen", file);
    return worker.fetch(new Request("https://pos.example/api/products/p3/image", { method: "PUT", headers: { authorization: `Bearer ${tokens[who]}` }, body: form }), env);
  };
  const png = new File([new Uint8Array([137, 80, 78, 71])], "foto.png", { type: "image/png" });
  assert.equal((await put("caj", png)).status, 403);
  assert.equal((await put("adm", new File(["x"], "a.txt", { type: "text/plain" }))).status, 400);
  const uploaded = await put("adm", png);
  assert.equal(uploaded.status, 200);
  const { image_key: key } = await uploaded.json();
  assert.ok(media.has(key));
  const search = await (await call("/api/products?q=Tijera", null, "caj", "GET")).json();
  assert.equal(search.results[0].image_key, key);
  const cleanup = await (await call("/api/promotions/admin/cleanup", { dry_run: true })).json();
  assert.equal(cleanup.orphans, 0, "la foto del producto no se considera huérfana");
  assert.equal((await call("/api/products/p3/image", null, "adm", "DELETE")).status, 200);
  assert.equal(media.has(key), false);
  assert.equal(db.prepare("SELECT image_key FROM products WHERE id = 'p3'").get().image_key, null);
});
