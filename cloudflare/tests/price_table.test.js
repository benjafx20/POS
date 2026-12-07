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

test("edición en tabla: PATCH solo con costo y venta no toca el stock y deja historial", async () => {
  const { db, call } = await setup();
  db.exec("UPDATE products SET stock = 3 WHERE id = 'p1'"); // p. ej. una venta entre que se abrió la tabla y se guardó
  const response = await call("/api/products/p1", { cost_price_clp: 1100, sale_price_clp: 1700, reason: "Lista nueva" }, "adm", "PATCH");
  assert.equal(response.status, 200, await response.clone().text());
  const saved = db.prepare("SELECT price_clp, cost_price_clp, stock FROM products WHERE id = 'p1'").get();
  assert.deepEqual({ ...saved }, { price_clp: 1700, cost_price_clp: 1100, stock: 3 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_history WHERE product_id = 'p1'").get().n, 0, "sin ajuste de stock");
  const history = db.prepare("SELECT previous_sale_clp, new_sale_clp, reason FROM price_history WHERE product_id = 'p1'").get();
  assert.deepEqual({ ...history }, { previous_sale_clp: 1500, new_sale_clp: 1700, reason: "Lista nueva" });
  assert.equal((await call("/api/products/p1", { sale_price_clp: 1800 }, "adm", "PATCH")).status, 400, "el motivo es obligatorio");
  assert.equal((await call("/api/products/p1", { sale_price_clp: 1800, reason: "x" }, "caj", "PATCH")).status, 403);
});

test("edición en tabla: filtro por categoría solo para administración", async () => {
  const { call } = await setup();
  const admin = await (await call("/api/products?category_id=arte", null, "adm", "GET")).json();
  assert.deepEqual(admin.results.map((p) => p.id), ["p3"]);
  const cashier = await (await call("/api/products?q=Cu&category_id=arte", null, "caj", "GET")).json();
  assert.ok(cashier.results.some((p) => p.id === "p1"), "a cajeros/as el filtro no les aplica");
});

test("merma e historial tienen página propia fuera de la caja", () => {
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const caja = html.slice(html.indexOf('id="app-panel-caja"'), html.indexOf('id="app-panel-mermas"'));
  assert.ok(!caja.includes('id="writeoff-form"'), "la merma ya no está en Caja");
  assert.ok(!caja.includes('id="sales-history"'), "el historial ya no está en Caja");
  const adminStart = html.indexOf('id="inventory-admin"');
  for (const id of ["app-panel-mermas", "app-panel-historial"]) {
    const at = html.indexOf(`id="${id}"`);
    assert.ok(at > 0 && at < adminStart, `${id} existe y es visible para cajeros/as (fuera del bloque de administración)`);
  }
  assert.match(html, /data-nav-group-panel="inventario"[\s\S]*?data-app-section="mermas"/);
  assert.match(html, /data-app-section="historial" data-nav-group="historial"/);
  assert.ok(html.indexOf('id="app-panel-precios-tabla"') > adminStart);
});
