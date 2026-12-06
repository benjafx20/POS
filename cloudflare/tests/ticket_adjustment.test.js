import assert from "node:assert/strict";
import test from "node:test";
import worker, { __test } from "../src/worker.js";
import { crearBaseConMigraciones } from "./helpers/sqlite_d1.js";

function d1(db) {
  const statement = (sql) => {
    let values = [];
    const prepared = {
      sql,
      bind(...args) {
        values = args;
        prepared.values = values;
        return prepared;
      },
      first: async () => db.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...values) }),
      run: async () => {
        const result = db.prepare(sql).run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    };
    return prepared;
  };
  return {
    prepare: statement,
    async batch(statements) {
      db.exec("BEGIN");
      try {
        for (const item of statements) db.prepare(item.sql).run(...item.values);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return statements.map(() => ({ success: true }));
    },
  };
}

test("POS lets the cashier substitute an unavailable ticket item after explicit confirmation", async (t) => {
  const db = crearBaseConMigraciones();
  db.prepare(
    "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) VALUES ('cashier-1', 'cashier', 'Cashier', 'cashier', 'salt', 'hash')",
  ).run();
  db.prepare("INSERT INTO products (id, sku, name, price_clp, stock) VALUES ('requested', 'SKU-1', 'Producto solicitado', 800, 0)").run();
  db.prepare("INSERT INTO products (id, sku, name, price_clp, stock) VALUES ('replacement', 'SKU-2', 'Producto sustituto', 1000, 3)").run();
  const token = "ticket-edit-session-token-012345678901234";
  db.prepare("INSERT INTO sessions (token_hash, staff_id, expires_at) VALUES (?, 'cashier-1', ?)").run(
    await __test.sha256(token),
    Math.floor(Date.now() / 1000) + 3600,
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/vendida/")) {
      const requestBody = JSON.parse(options.body);
      return new Response(JSON.stringify({ estado: "PAGADA", venta_id: String(requestBody.venta_id) }), { status: 200 });
    }
    return new Response(JSON.stringify({
      numero_ticket: "T-100",
      estado: "PENDIENTE",
      items: [{ sku: "SKU-1", codigo_barras: "", cantidad: 2 }],
    }), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
    db.close();
  });

  const env = {
    DB: d1(db),
    ANALYZER_API_URL: "https://analyzer.example",
    ANALYZER_API_TOKEN: "server-token",
  };
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const request = (ticketAdjusted) => worker.fetch(new Request("https://pos.example/api/sales", {
    method: "POST",
    headers,
    body: JSON.stringify({
      request_id: crypto.randomUUID(),
      ticket_code: "T-100",
      ticket_adjusted: ticketAdjusted,
      items: [{ product_id: "replacement", quantity: 1 }],
      pagos: [{ medio: "efectivo", monto: 1000 }],
    }),
  }), env);

  const unconfirmed = await request(false);
  assert.equal(unconfirmed.status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sales").get().count, 0);

  const saleResponse = await request(true);
  assert.equal(saleResponse.status, 201);
  const sale = await saleResponse.json();
  assert.equal(sale.ticket_code, "T-100");
  assert.equal(sale.items[0].product_id, "replacement");
  assert.equal(db.prepare("SELECT stock FROM products WHERE id = 'replacement'").get().stock, 2);
  const audit = db.prepare("SELECT event_type, target_id FROM audit_events WHERE event_type = 'ticket_ajustado_en_pos'").get();
  assert.equal(audit.event_type, "ticket_ajustado_en_pos");
  assert.equal(audit.target_id, "T-100");
});
