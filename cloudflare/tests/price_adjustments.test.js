import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import worker, { __test } from "../src/worker.js";
import { computeChanges, normalizeAdjustment, parseHundredths } from "../src/price-adjustments.js";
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

// Mismos productos que los fixtures de tests_precios.py de la referencia.
const product = (overrides) => ({ id: "x", sku: "X", name: "X", cost_price_clp: 1000, price_clp: 1500, version: 0, ...overrides });
const one = (body, p = product()) => computeChanges([p], normalizeAdjustment(body)).changes[0]?.next;

test("ajuste por margen: mismos resultados que la referencia", () => {
  assert.equal(one({ tipo: "margen", sentido: "subir", porcentaje: "30" }), 1950);
  assert.equal(one({ tipo: "margen", sentido: "bajar", porcentaje: "10" }), 1350);
  assert.equal(one({ tipo: "margen", sentido: "subir", porcentaje: "25" }, product({ cost_price_clp: 0, price_clp: 500 })), 625);
  assert.throws(() => normalizeAdjustment({ tipo: "margen", sentido: "bajar", porcentaje: "101" }), /no puede superar 100%/);
  assert.throws(() => normalizeAdjustment({ tipo: "margen", sentido: "subir", porcentaje: "0" }), /mayor a cero/);
  assert.throws(() => normalizeAdjustment({ tipo: "margen", sentido: "subir", porcentaje: "-5" }), /número positivo/);
  assert.equal(normalizeAdjustment({ tipo: "margen", sentido: "subir", porcentaje: "10" }).rule, "Subir precios 10% sobre el precio de venta actual");
});

test("cambio personalizado: porcentaje, monto fijo, costo y protección bajo costo", () => {
  assert.equal(one({ tipo: "personalizado", campo: "venta", sentido: "aumentar", tipo_valor: "porcentaje", valor: "10" }), 1650);
  assert.equal(one({ tipo: "personalizado", campo: "costo", sentido: "disminuir", tipo_valor: "monto", valor: "250" }), 750);
  const protectedRun = computeChanges(
    [product(), product({ id: "y", cost_price_clp: 0, price_clp: 500 })],
    normalizeAdjustment({ tipo: "personalizado", campo: "venta", sentido: "disminuir", tipo_valor: "porcentaje", valor: "50", omitir: "1" }),
  );
  assert.equal(protectedRun.skipped, 1, "1500 → 750 queda bajo el costo 1000 y se omite");
  assert.deepEqual(protectedRun.changes.map((c) => c.next), [250], "con costo 0 no hay protección, igual que la referencia");
  assert.equal(normalizeAdjustment({ tipo: "personalizado", campo: "venta", sentido: "aumentar", tipo_valor: "monto", valor: "100" }).rule, "Aumentar Precio de venta en $100 CLP");
});

test("redondeo a pesos con medio peso hacia arriba y sin errores de coma flotante", () => {
  assert.equal(parseHundredths("12,5", "x"), 1250);
  assert.equal(one({ tipo: "margen", sentido: "subir", porcentaje: "15" }, product({ price_clp: 1000 })), 1150);
  assert.equal(one({ tipo: "margen", sentido: "subir", porcentaje: "10" }, product({ price_clp: 5 })), 6, "5,5 → 6");
  assert.equal(one({ tipo: "margen", sentido: "bajar", porcentaje: "10" }, product({ cost_price_clp: 0, price_clp: 5 })), undefined, "4,5 → 5: igual al anterior, no se cuenta como cambio");
  assert.equal(one({ tipo: "margen", sentido: "subir", porcentaje: "0,01" }, product({ price_clp: 49_999 })), 50_004, "49.999 × 1,0001 = 50.003,9999");
  const noCost = computeChanges([product({ cost_price_clp: null })], normalizeAdjustment({ tipo: "margen", sentido: "subir", porcentaje: "10" }));
  assert.equal(noCost.withoutCost, 1);
  assert.equal(noCost.changes.length, 0);
});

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
  `);
  const tokens = {};
  for (const [staffId, token] of [["adm", "admin-price-token-0123456789012345678901"], ["caj", "cashier-price-token-012345678901234567890"]]) {
    db.prepare("INSERT INTO sessions (token_hash, staff_id, expires_at) VALUES (?, ?, ?)").run(await __test.sha256(token), staffId, Math.floor(Date.now() / 1000) + 3600);
    tokens[staffId] = token;
  }
  const env = { DB: d1(db) };
  const call = (path, body, who = "adm", method = "POST") => worker.fetch(new Request(`https://pos.example${path}`, {
    method,
    headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  return { db, env, call };
}

test("API: vista previa no escribe; aplicar actualiza precios, deja historial por ajuste y por producto", async () => {
  const { db, call } = await setup();
  const body = { tipo: "margen", alcance: "categoria", categoria_id: "cuadernos", sentido: "subir", porcentaje: "10" };
  assert.equal((await call("/api/price-adjustments/preview", body, "caj")).status, 403);

  const preview = await (await call("/api/price-adjustments/preview", body)).json();
  assert.equal(preview.total, 2);
  assert.equal(preview.sin_costo, 1);
  assert.deepEqual(preview.filas.map((f) => [f.sku, f.anterior, f.nuevo]), [["PRE-002", 500, 550], ["PRE-001", 1500, 1650]]);
  assert.equal(db.prepare("SELECT price_clp FROM products WHERE id = 'p1'").get().price_clp, 1500, "la vista previa no modifica");

  const applied = await call("/api/price-adjustments", body);
  assert.equal(applied.status, 201);
  assert.equal((await applied.json()).aplicados, 2);
  const prices = Object.fromEntries(db.prepare("SELECT id, price_clp FROM products").all().map((r) => [r.id, r.price_clp]));
  assert.deepEqual(prices, { p1: 1650, p2: 550, p3: 1200, p4: 900 }, "fuera de la categoría y sin costo no cambian");
  const history = db.prepare("SELECT product_id, previous_sale_clp, new_sale_clp, previous_cost_clp, new_cost_clp, reason FROM price_history ORDER BY product_id").all();
  assert.equal(history.length, 2);
  assert.equal(history[0].previous_sale_clp, 1500);
  assert.equal(history[0].new_sale_clp, 1650);
  assert.equal(history[0].new_cost_clp, 1000);
  assert.match(history[0].reason, /^Ajuste masivo: Subir precios 10% .*categoría Cuadernos/);
  const log = await (await call("/api/price-adjustments", null, "adm", "GET")).json();
  assert.equal(log.ajustes.length, 1);
  assert.equal(log.ajustes[0].affected_products, 2);
  assert.equal(log.ajustes[0].category_name, "Cuadernos");
  assert.equal(log.ajustes[0].created_by, "Admin");
  assert.equal(log.ajustes[0].detalle.length, 2);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'ajuste_precios'").get().n, 1);
  assert.equal(db.prepare("SELECT version FROM products WHERE id = 'p1'").get().version, 1);
});

test("API: si un producto cambia a mitad del ajuste no se modifica ninguno", async () => {
  const { db, env, call } = await setup();
  // Simula una edición concurrente: entre la lectura y la escritura, otro usuario guarda el producto p3.
  const batch = env.DB.batch.bind(env.DB);
  env.DB.batch = async (statements) => {
    db.exec("UPDATE products SET version = version + 1 WHERE id = 'p3'");
    return batch(statements);
  };
  const response = await call("/api/price-adjustments", { tipo: "personalizado", campo: "venta", sentido: "aumentar", tipo_valor: "monto", valor: "100" });
  assert.equal(response.status, 409);
  const prices = db.prepare("SELECT id, price_clp FROM products ORDER BY id").all().map((r) => r.price_clp);
  assert.deepEqual(prices, [1500, 500, 1200, 900]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM price_adjustments").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM price_history").get().n, 0);
});

test("UI: pantalla Ajuste de Precios en Precios y Promociones, solo admin", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(html, /data-app-section="precios"/);
  assert.match(html, /id="app-panel-precios"/);
  assert.match(html, /id="price-adjustment-form"/);
  assert.match(app, /"precios"/);
  assert.match(app, /\/api\/price-adjustments\/preview/);
});
