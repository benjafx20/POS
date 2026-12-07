import test from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { __catalogTest, handleCatalogRoute, normalizeCatalogRows, parseCatalogCsv } from "../src/catalog.js";
import { __discountTest } from "../src/discounts.js";
import { __reportsTest, handleReportsRoute } from "../src/reports.js";
import { handleAuditRoute } from "../src/audit.js";
import { __staffTest } from "../src/staff.js";
import { calculateSaleQuote, resolvePayments } from "../src/pricing.js";
import worker, { __test, cartMatchesTicket, normalizeAnalyzerTicket, normalizeCart } from "../src/worker.js";

async function workerEnvironment(actor, saleState = null) {
  const token = "test-session-token-012345678901234567890123";
  const tokenHash = await __test.sha256(token);
  const state = saleState ?? {};
  state.queries ??= [];
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) {
          values = args;
          statement.values = values;
          state.queries.push({ sql, values });
          return statement;
        },
        first: async () => {
          if (sql.includes("FROM sessions JOIN staff")) return values[0] === tokenHash ? actor : null;
          if (sql.includes("SELECT sales.id")) return state.sale ?? null;
          if (sql.includes("FROM staff WHERE username")) return null;
          return null;
        },
        all: async () => {
          if (sql.includes("FROM sale_items WHERE sale_id")) return { results: state.items ?? [] };
          if (sql.includes("FROM sale_payments WHERE sale_id")) return { results: [] };
          return { results: [] };
        },
        run: async () => ({ success: true }),
      };
      return statement;
    },
    async batch(statements) {
      state.batchCount = (state.batchCount ?? 0) + 1;
      for (const statement of statements) {
        if (statement.sql.startsWith("INSERT INTO sale_void_operations")) {
          if (state.sale.status !== "completed") throw new Error("sale_already_voided");
        }
        if (statement.sql.startsWith("UPDATE sales SET status = 'voided'")) {
          state.sale.status = "voided";
          state.sale.void_reason = statement.values[0];
          for (const item of state.items ?? []) state.stock += item.quantity;
        }
        if (statement.sql.startsWith("INSERT INTO stock_history")) state.stock += statement.values[2];
      }
      return statements.map(() => ({ success: true }));
    },
  };
  return { token, state, env: { DB: db } };
}

function reportsDatabase() {
  const state = { queries: [], audit: [] };
  const completedAndVoided = [
    {
      id: 21, cashier_id: "cashier-1", ticket_code: null, subtotal_clp: 10000,
      discount_clp: 0, iva_clp: 1597, total_clp: 10000, change_clp: 0,
      status: "completed", created_at: "2026-11-18T15:00:00.000Z",
      cashier: "Cashier One", cashier_username: "cashier1",
    },
    {
      id: 20, cashier_id: "cashier-1", ticket_code: "VOID-1", subtotal_clp: 7000,
      discount_clp: 0, iva_clp: 1118, total_clp: 7000, change_clp: 0,
      status: "voided", created_at: "2026-11-18T14:00:00.000Z",
      cashier: "Cashier One", cashier_username: "cashier1",
    },
  ];
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        sql,
        bind(...args) {
          values = args;
          statement.values = values;
          state.queries.push({ sql, values });
          return statement;
        },
        first: async () => {
          if (sql.includes("SELECT id FROM staff WHERE id = ?")) {
            return values[0] === "cashier-1" ? { id: "cashier-1" } : null;
          }
          if (sql.includes("SUM(CASE WHEN s.status = 'completed'")) {
            return {
              completed_count: 1, completed_total: 10000, completed_subtotal: 10000,
              completed_discount: 0, recorded_iva: 1597, missing_iva_count: 0,
              voided_count: 1, voided_total: 7000,
            };
          }
          if (sql.includes("SUM(i.quantity)")) return { units: 2 };
          if (sql.includes("COUNT(*) AS count FROM sales")) return { count: 2 };
          if (sql.includes("SELECT COUNT(*) AS active_skus")) {
            return {
              active_skus: 1, units: 0, known_cost_value: 0, sale_value: 0,
              missing_cost_products: 1, missing_cost_units: 0, critical: 0, out_of_stock: 1,
            };
          }
          if (sql.includes("SELECT id FROM categories WHERE id = ?")) return { id: values[0] };
          return null;
        },
        all: async () => {
          if (sql.includes("WITH day_bounds")) {
            return { results: [{ day: "2026-11-18", total: 10000, count: 1 }] };
          }
          if (sql.includes("SELECT id, username, display_name FROM staff")) {
            return { results: [{ id: "cashier-1", username: "cashier1", display_name: "Cashier One" }] };
          }
          if (sql.includes("COUNT(s.id) AS count") && sql.includes("GROUP BY st.id")) {
            return { results: [{ name: "Cashier One", count: 1, total: 10000 }] };
          }
          if (sql.includes("SELECT p.medium")) {
            return { results: [{ medium: "efectivo", count: 1, total: 10000 }] };
          }
          if (sql.includes("GROUP BY i.sku, i.product_name")) {
            return { results: [{ sku: "R-1", name: "Book", quantity: 2, total: 10000 }] };
          }
          if (sql.includes("p.active = 1 AND p.stock <= p.minimum_stock")) {
            return { results: [{ sku: "LOW-1", name: "Low book", category: "Books", current_stock: 1, minimum_stock: 2, shortage: 1 }] };
          }
          if (sql.includes("SELECT s.id, s.cashier_id")) return { results: completedAndVoided };
          if (sql.includes("SELECT sale_id, medium FROM sale_payments")) {
            return { results: [{ sale_id: 21, medium: "efectivo" }, { sale_id: 20, medium: "tarjeta" }] };
          }
          if (sql.includes("SELECT id, name FROM categories WHERE active = 1")) {
            return { results: [{ id: "c1", name: "Books" }] };
          }
          if (sql.includes("FROM products p") && sql.includes("ORDER BY p.name COLLATE NOCASE")) {
            return {
              results: [{
                id: "p1", sku: "=1+1", name: "Uncosted", current_stock: 0, minimum_stock: 0,
                cost_price_clp: null, sale_price_clp: 500, cost_value: null, sale_value: 0,
                category: "Books", brand: "",
              }],
            };
          }
          return { results: [] };
        },
        run: async () => {
          if (sql.includes("INSERT INTO audit_events")) state.audit.push(values);
          return { success: true };
        },
      };
      return statement;
    },
  };
  return { db, state };
}

test("analyzer tickets carry only exact identifiers and positive integer quantities", () => {
  const lines = normalizeAnalyzerTicket({
    numero_ticket: "A-42",
    estado: "PENDIENTE",
    total_cotizado: 999999,
    items: [{ sku: " SKU-1 ", codigo_barras: "123", nombre: "ignorado", cantidad: 2 }],
  }, "A-42");
  assert.deepEqual(lines, [{ sku: "SKU-1", barcode: "123", quantity: 2 }]);
  assert.throws(() => normalizeAnalyzerTicket({
    numero_ticket: "A-42", estado: "PENDIENTE", items: [{ sku: "", codigo_barras: "", cantidad: 1 }],
  }, "A-42"), /sin SKU ni código/);
  assert.throws(() => normalizeAnalyzerTicket({
    numero_ticket: "A-42", estado: "PENDIENTE", items: [{ sku: "SKU-1", cantidad: 1.5 }],
  }, "A-42"), /cantidad inválida/);
});

test("cart quantities are combined and reject overflow or malformed values", () => {
  assert.deepEqual(normalizeCart([
    { product_id: "p1", quantity: 2 },
    { product_id: "p1", quantity: 3 },
  ]), [{ product_id: "p1", quantity: 5 }]);
  assert.throws(() => normalizeCart([{ product_id: "p1", quantity: 1.1 }]), /línea inválida/);
  assert.throws(() => normalizeCart([
    { product_id: "p1", quantity: 9000 },
    { product_id: "p1", quantity: 1000 },
  ]), /límite permitido/);
});

test("ticket checkout requires the cart to match canonical POS product quantities", () => {
  assert.equal(cartMatchesTicket(
    [{ product_id: "p1", quantity: 2 }, { product_id: "p2", quantity: 1 }],
    [{ product_id: "p1", quantity: 2 }, { product_id: "p2", quantity: 1 }],
  ), true);
  assert.equal(cartMatchesTicket(
    [{ product_id: "p1", quantity: 3 }],
    [{ product_id: "p1", quantity: 2 }],
  ), false);
});

test("ticket lookup uses the analyzer service binding and maps POS price and stock", async () => {
  let captured;
  const ANALYZER = {
    async fetch(url, options) {
      captured = { url: String(url), options };
      return new Response(JSON.stringify({
        numero_ticket: "T 1",
        estado: "PENDIENTE",
        total_cotizado: 1,
        items: [{ sku: "SKU-1", codigo_barras: "", nombre: "Analyzer name", precio: 1, cantidad: 2 }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  };
  const product = { id: "p1", sku: "SKU-1", barcode: null, name: "POS product", price_clp: 1250, stock: 7, active: 1 };
  const db = {
    prepare(sql) {
      return {
        bind(value) {
          return {
            first: async () => sql.includes("WHERE sku = ?") ? product : sql.includes("WHERE id = ?") ? product : null,
          };
        },
      };
    },
  };
  const result = await __test.resolveTicket(db, "T 1", {
    ANALYZER_API_URL: "https://analyzer.example/",
    ANALYZER_API_TOKEN: "server-secret",
    ANALYZER,
  });
  assert.match(captured.url, /\/api\/integracion\/ordenes\/T%201\/$/);
  assert.equal(captured.options.headers.Authorization, "Bearer server-secret");
  assert.deepEqual(result.items, [{
    product_id: "p1", quantity: 2, sku: "SKU-1", name: "POS product", price_clp: 1250, stock: 7,
  }]);
  assert.equal(result.total_cotizado, 1);
});

test("sale notification uses the analyzer service binding and confirms the matching sale", async () => {
  let captured;
  const result = await __test.notifyAnalyzer(
    { ticket_code: "T 1", id: "sale-1" },
    {
      ANALYZER_API_URL: "https://analyzer.example/",
      ANALYZER_API_TOKEN: "server-secret",
      ANALYZER: {
        async fetch(url, options) {
          captured = { url: String(url), options };
          return new Response(JSON.stringify({ estado: "PAGADA", venta_id: "sale-1" }), { status: 200 });
        },
      },
    },
  );
  assert.equal(result, "confirmed");
  assert.match(captured.url, /\/api\/integracion\/ordenes\/T%201\/vendida\/$/);
  assert.equal(captured.options.method, "POST");
  assert.equal(captured.options.headers.Authorization, "Bearer server-secret");
  assert.deepEqual(JSON.parse(captured.options.body), { venta_id: "sale-1" });
});

test("POS exposes exact live stock lookup only to the shared server integration token", async () => {
  const product = { id: "p1", sku: "SKU-1", barcode: "1001", name: "POS product", stock: 7, price_clp: 1250, active: 1 };
  const env = {
    ANALYZER_API_TOKEN: "shared-server-token",
    DB: {
      prepare(sql) {
        return {
          bind(value) {
            return {
              first: async () => sql.includes("WHERE sku = ?") && value === "SKU-1"
                ? product
                : sql.includes("WHERE barcode = ?") && value === "1001"
                  ? product
                  : null,
            };
          },
        };
      },
    },
  };
  const body = JSON.stringify({ items: [{ sku: "SKU-1", barcode: "1001" }, { sku: "MISSING", barcode: "" }] });
  const unauthorized = await worker.fetch(new Request("https://pos.example/api/integracion/stock", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
    body,
  }), env);
  assert.equal(unauthorized.status, 401);
  const response = await worker.fetch(new Request("https://pos.example/api/integracion/stock", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer shared-server-token" },
    body,
  }), env);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.results.map(({ found, stock }) => [found, stock]), [[true, 7], [false, undefined]]);
});

test("staff login issues a session, exposes its role, and logout revokes it", async () => {
  const salt = "00112233445566778899aabbccddeeff";
  const password = "correct horse battery";
  const staff = {
    id: "staff-1",
    username: "cashier",
    display_name: "Cashier",
    role: "cashier",
    password_salt: salt,
    password_hash: pbkdf2Sync(password, Buffer.from(salt, "hex"), __test.PBKDF2_ITERATIONS, 32, "sha256").toString("hex"),
  };
  let savedSession = null;
  let clearedAttempts = false;
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            first: async () => sql.includes("FROM staff WHERE username")
              ? staff
              : sql.includes("FROM sessions JOIN staff")
                ? (savedSession?.token_hash === values[0] ? staff : null)
                : null,
            run: async () => {
              if (sql.startsWith("INSERT INTO sessions")) savedSession = { token_hash: values[0] };
              if (sql.startsWith("DELETE FROM sessions")) savedSession = null;
              if (sql === "DELETE FROM login_attempts WHERE attempt_key = ?") clearedAttempts = true;
              return { success: true };
            },
          };
        },
      };
    },
  };
  const env = { DB: db };
  const login = await worker.fetch(new Request("https://pos.example/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "cashier", password }),
  }), env);
  assert.equal(login.status, 200);
  assert.equal(clearedAttempts, true);
  const session = await login.json();
  assert.equal(session.user.role, "cashier");
  assert.ok(savedSession.token_hash);

  const me = await worker.fetch(new Request("https://pos.example/api/auth/me", {
    headers: { authorization: `Bearer ${session.token}` },
  }), env);
  assert.equal((await me.json()).user.role, "cashier");

  await worker.fetch(new Request("https://pos.example/api/auth/logout", {
    method: "POST",
    headers: { authorization: `Bearer ${session.token}` },
  }), env);
  const revoked = await worker.fetch(new Request("https://pos.example/api/auth/me", {
    headers: { authorization: `Bearer ${session.token}` },
  }), env);
  assert.equal(revoked.status, 401);
});

test("staff login throttles repeated failures by username and Cloudflare client IP", async () => {
  const salt = "00112233445566778899aabbccddeeff";
  const password = "correct horse battery";
  const staff = {
    id: "staff-1",
    username: "cashier",
    display_name: "Cashier",
    role: "cashier",
    password_salt: salt,
    password_hash: pbkdf2Sync(password, Buffer.from(salt, "hex"), __test.PBKDF2_ITERATIONS, 32, "sha256").toString("hex"),
  };
  const state = { attempts: 0, staffLookups: 0 };
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            first: async () => {
              if (sql.trimStart().startsWith("INSERT INTO login_attempts")) {
                state.attempts += 1;
                return { attempts: state.attempts };
              }
              if (sql.includes("FROM staff WHERE username")) {
                state.staffLookups += 1;
                return staff;
              }
              return null;
            },
            run: async () => {
              if (sql === "DELETE FROM login_attempts WHERE attempt_key = ?") state.attempts = 0;
              return { success: true };
            },
          };
        },
      };
    },
  };
  const env = { DB: db };
  const login = (candidatePassword) => worker.fetch(new Request("https://pos.example/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.8" },
    body: JSON.stringify({ username: "cashier", password: candidatePassword }),
  }), env);

  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal((await login("incorrect password")).status, 401);
  }
  assert.equal((await login(password)).status, 200);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal((await login("incorrect password")).status, 401);
  }
  const throttled = await login("incorrect password");
  assert.equal(throttled.status, 429);
  assert.equal(state.staffLookups, 10);
});

test("staff passwords require eight characters plus upper/lowercase, number and symbol", () => {
  assert.doesNotThrow(() => __staffTest.validatePassword("Abcd123!", "demo-user", "Demo Operator"));
  assert.throws(() => __staffTest.validatePassword("Abcd12!", "demo-user", "Demo Operator"), /8 caracteres/);
  assert.throws(() => __staffTest.validatePassword("abcdefgh!", "demo-user", "Demo Operator"), /mayúscula.*número/);
});

test("cashiers cannot access staff administration or void a sale without active admin authorization", async () => {
  const actor = { id: "cashier-1", username: "cashier", display_name: "Cashier", role: "cashier" };
  const { token, state, env } = await workerEnvironment(actor, {
    sale: { id: 8, cashier_id: "another-cashier", status: "completed", total_clp: 500, created_at: new Date().toISOString() },
    items: [{ product_id: "book-1", quantity: 2 }],
    stock: 3,
  });
  const headers = { authorization: `Bearer ${token}` };
  const staffResponse = await worker.fetch(new Request("https://pos.example/api/staff", { headers }), env);
  assert.equal(staffResponse.status, 403);

  const historyResponse = await worker.fetch(new Request("https://pos.example/api/sales?limit=30", { headers }), env);
  assert.equal(historyResponse.status, 200);
  assert.match(state.queries.find(({ sql }) => sql.includes("sales.cashier_id = ?"))?.sql ?? "",
    /WHERE sales\.cashier_id = \? AND sales\.created_at >= \? AND sales\.created_at < \?/);

  const hiddenReceipt = await worker.fetch(new Request("https://pos.example/api/sales/8", { headers }), env);
  assert.equal(hiddenReceipt.status, 404);

  const voidResponse = await worker.fetch(new Request("https://pos.example/api/sales/8/void", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ motivo: "Error de caja", admin_usuario: "admin", admin_password: "invalid" }),
  }), env);
  assert.equal(voidResponse.status, 403);
  assert.equal(state.batchCount ?? 0, 0);
  assert.equal(state.stock, 3);
});

test("cashier visibility boundaries use Santiago midnight across seasonal offset changes", () => {
  assert.equal(__test.santiagoMidnightUtc("2026-07-13"), "2026-07-13T04:00:00.000Z");
  assert.equal(__test.santiagoMidnightUtc("2026-01-15"), "2026-01-15T03:00:00.000Z");
  assert.equal(__test.santiagoMidnightUtc("2026-09-06"), "2026-09-06T04:00:00.000Z");
  assert.equal(__test.santiagoDateKey(Date.parse("2026-07-14T03:30:00.000Z")), "2026-07-13");
});

test("reports are admin-only and separate completed totals from annulled sales", async () => {
  const { db, state } = reportsDatabase();
  const cashier = await handleReportsRoute(
    new Request("https://pos.example/api/reports/sales"),
    { DB: db },
    { id: "cashier-1", role: "cashier" },
  );
  assert.equal(cashier.status, 403);
  assert.equal(state.queries.length, 0);

  const response = await handleReportsRoute(
    new Request("https://pos.example/api/reports/sales?desde=2026-11-18&hasta=2026-11-18"),
    { DB: db },
    { id: "admin-1", role: "admin" },
  );
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.metrics.completed_count, 1);
  assert.equal(report.metrics.completed_total, 10000);
  assert.equal(report.metrics.voided_count, 1);
  assert.equal(report.metrics.voided_total, 7000);
  assert.equal(report.sales.length, 2);
  assert.equal(report.sales.find((sale) => sale.status === "voided").state_label, "Anulada");
  assert.deepEqual(report.per_payment, [{ medium: "efectivo", name: "Efectivo", count: 1, total: 10000 }]);

  const dayQuery = state.queries.find(({ sql }) => sql.includes("WITH day_bounds"));
  assert.ok(dayQuery);
  assert.deepEqual(dayQuery.values, ["2026-11-18", "2026-11-18T03:00:00.000Z", "2026-11-19T03:00:00.000Z"]);
  const completedPaymentQuery = state.queries.find(({ sql }) => sql.includes("SELECT p.medium"));
  assert.match(completedPaymentQuery.sql, /s\.status = 'completed'/);
});

test("audit history is admin-only and filters events by user and inclusive UTC dates", async () => {
  const queries = [];
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; queries.push({ sql, values }); return statement; },
        first: async () => ({ count: 1 }),
        all: async () => sql.includes("DISTINCT event_type")
          ? { results: [{ event_type: "merma_stock" }] }
          : { results: [{
            id: 1, event_type: "merma_stock", actor_id: "admin-1", actor_username: "admin",
            actor_role: "admin", target_id: "writeoff-1", details_json: '{"quantity":1}',
            client_ip: null, created_at: "2026-11-18T12:00:00.000Z",
          }] },
      };
      return statement;
    },
  };
  const response = await handleAuditRoute(
    new Request("https://pos.example/api/audit?usuario=adm&fecha_desde=2026-11-18&fecha_hasta=2026-11-18&page=1"),
    { DB: db },
    { role: "admin" },
  );
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(payload.results[0].details.quantity, 1);
  assert.deepEqual(payload.types, ["merma_stock"]);
  const pageQuery = queries.find(({ sql }) => sql.includes("ORDER BY created_at"));
  assert.deepEqual(pageQuery.values, [
    "adm",
    "2026-11-18T00:00:00.000Z",
    "2026-11-19T00:00:00.000Z",
    25,
    0,
  ]);
  const cashierResponse = await handleAuditRoute(
    new Request("https://pos.example/api/audit"),
    { DB: db },
    { role: "cashier" },
  );
  assert.equal(cashierResponse.status, 403);
});

test("sales CSV exports use Santiago-local dates and keep annulled sales visible", async () => {
  const { db } = reportsDatabase();
  const admin = { id: "admin-1", role: "admin" };
  const salesResponse = await handleReportsRoute(
    new Request("https://pos.example/api/reports/sales/export.csv?conjunto=sales&desde=2026-11-18&hasta=2026-11-18"),
    { DB: db },
    admin,
  );
  const salesCsv = await salesResponse.text();
  assert.match(salesCsv, /"21";"18\/11\/2026 12:00"/);
  assert.match(salesCsv, /"20";"18\/11\/2026 11:00".*"Anulada"/);

  const summaryResponse = await handleReportsRoute(
    new Request("https://pos.example/api/reports/sales/export.csv?conjunto=summary&desde=2026-11-18&hasta=2026-11-18"),
    { DB: db },
    admin,
  );
  assert.match(await summaryResponse.text(), /"18\/11\/2026";"1";"10000"/);

  const printResponse = await handleReportsRoute(
    new Request("https://pos.example/api/reports/sales/print?desde=2026-11-18&hasta=2026-11-18"),
    { DB: db },
    admin,
  );
  const printHtml = await printResponse.text();
  assert.match(printHtml, /Período: 18\/11\/2026 al 18\/11\/2026/);
  assert.match(printHtml, /21<\/td><td>18\/11\/2026 12:00/);
});

test("cash close returns daily completed and annulled totals and audits the close", async () => {
  const { db, state } = reportsDatabase();
  const response = await handleReportsRoute(
    new Request("https://pos.example/api/reports/close", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dia: "2026-11-18" }),
    }),
    { DB: db },
    { id: "admin-1", username: "admin", display_name: "Admin", role: "admin" },
  );
  assert.equal(response.status, 200);
  const closure = await response.json();
  assert.equal(closure.cantidad_ventas, 1);
  assert.equal(closure.total_vendido, 10000);
  assert.equal(closure.cantidad_anuladas, 1);
  assert.equal(closure.total_anulado, 7000);
  assert.equal(closure.auditoria_registrada, true);
  assert.equal(state.audit.length, 1);
  assert.equal(state.audit[0][0], "cierre_caja");
  assert.equal(JSON.parse(state.audit[0][5]).total_vendido, 10000);
});

test("inventory report retains unverified costs and exports filtered semicolon CSV", async () => {
  const { db, state } = reportsDatabase();
  const response = await handleReportsRoute(
    new Request("https://pos.example/api/reports/inventory/export.csv?categoria=c1&estado=agotado"),
    { DB: db },
    { id: "admin-1", role: "admin" },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/csv/);
  const csv = await response.text();
  assert.match(csv, /"SKU";"Producto";"Categoria";"Marca"/);
  assert.match(csv, /'=\u0031\+1/);
  assert.match(csv, /Productos con costo sin verificar/);
  const inventoryQuery = state.queries.find(({ sql }) => sql.includes("FROM products p") && sql.includes("ORDER BY p.name COLLATE NOCASE"));
  assert.match(inventoryQuery.sql, /p\.category_id = \?/);
  assert.match(inventoryQuery.sql, /p\.stock = 0/);
  assert.equal(__reportsTest.csvCell("=1+1"), "\"'=1+1\"");
});

test("sales reports reject overly wide ranges before querying D1", async () => {
  const { db, state } = reportsDatabase();
  const response = await handleReportsRoute(
    new Request("https://pos.example/api/reports/sales?desde=2025-01-01&hasta=2026-11-18"),
    { DB: db },
    { id: "admin-1", role: "admin" },
  );
  assert.equal(response.status, 400);
  assert.equal(state.queries.length, 0);
});

test("administrator voids a sale once and restores every sold unit", async () => {
  const actor = { id: "admin-1", username: "admin", display_name: "Admin", role: "admin" };
  const { token, state, env } = await workerEnvironment(actor, {
    sale: {
      id: 8, cashier_id: "cashier-1", ticket_code: null, subtotal_clp: 500, discount_clp: 0,
      iva_clp: 80, total_clp: 500, change_clp: 0, notification_state: "not_applicable",
      status: "completed", void_reason: "", voided_at: null, voided_by: null,
      void_authorized_by: null, created_at: new Date().toISOString(), cashier: "Cashier",
    },
    items: [{ product_id: "book-1", quantity: 2 }],
    stock: 3,
  });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const first = await worker.fetch(new Request("https://pos.example/api/sales/8/void", {
    method: "POST", headers, body: JSON.stringify({ motivo_predefinido: "Error de cobro", motivo: "Venta duplicada" }),
  }), env);
  assert.equal(first.status, 200);
  const voidedSale = await first.json();
  assert.equal(voidedSale.status, "voided");
  assert.equal(voidedSale.void_reason, "[Error de cobro] Venta duplicada");
  assert.equal(state.stock, 5);
  assert.equal(state.batchCount, 1);

  const replay = await worker.fetch(new Request("https://pos.example/api/sales/8/void", {
    method: "POST", headers, body: JSON.stringify({ motivo: "Venta duplicada" }),
  }), env);
  assert.equal(replay.status, 409);
  assert.equal(state.stock, 5);
  assert.equal(state.batchCount, 1);
});

test("catalog CSV requires explicit stock, price, and active fields and supports quoted cells", () => {
  const headers = "sku,barcode,category,brand,supplier,name,description,cost_price_clp,sale_price_clp,current_stock,minimum_stock,active";
  const csv = `${headers}\nSKU-1,,Libros,Marca,Proveedor,Libro,"Descripción, con coma",500,1000,7,2,true`;
  const references = {
    categories: new Map([["libros", "category-1"]]),
    brands: new Map([["marca", "brand-1"]]),
    suppliers: new Map([["proveedor", "supplier-1"]]),
  };
  const [product] = normalizeCatalogRows(parseCatalogCsv(csv), references);
  assert.equal(product.description, "Descripción, con coma");
  assert.equal(product.current_stock, 7);
  assert.equal(product.category_id, "category-1");

  const missingStock = `${headers}\nSKU-2,,Libros,Marca,Proveedor,Libro,,500,1000,,2,true`;
  assert.throws(() => normalizeCatalogRows(parseCatalogCsv(missingStock), references), /current_stock debe contener un entero explícito/);
  assert.throws(() => parseCatalogCsv(`${headers.replace(",current_stock", "")}\nSKU-1,,,,Libro,,500,1000,7,2,true`), /requiere exactamente estas columnas/);
  assert.throws(() => parseCatalogCsv(`${headers}\nSKU-1,,Libros,Marca,Proveedor,"Libro`), /sin cerrar/);
  assert.throws(() => normalizeCatalogRows(parseCatalogCsv(`${headers}\nSKU-2,,Libros,Marca,Proveedor,Libro,,500,1000,7,,true`), references), /minimum_stock debe contener un entero explícito/);
});

test("inventory write-offs require a UUID request key, a supported reason, and a detailed observation", () => {
  const valid = __catalogTest.normalizeWriteoff({
    request_id: "8a39c992-aacc-4be5-88a5-05f50bb37cc0",
    product_id: "book-1",
    quantity: 2,
    reason: "Dañado en tienda",
    observation: "Se mojaron las cubiertas.",
  });
  assert.equal(valid.quantity, 2);
  assert.throws(() => __catalogTest.normalizeWriteoff({
    request_id: "bad-key",
    product_id: "book-1",
    quantity: 2,
    reason: "Dañado en tienda",
    observation: "Se mojaron las cubiertas.",
  }), /UUID válido/);
  assert.throws(() => __catalogTest.normalizeWriteoff({
    request_id: "8a39c992-aacc-4be5-88a5-05f50bb37cc0",
    product_id: "book-1",
    quantity: 0,
    reason: "Otro motivo",
    observation: "Detalle.",
  }), /cantidad debe ser un entero/);
});

test("new catalog products cannot omit current or minimum stock", () => {
  const input = {
    sku: "SKU-1",
    name: "Libro",
    cost_price_clp: 500,
    sale_price_clp: 1000,
    minimum_stock: 2,
    active: true,
  };
  assert.throws(() => __catalogTest.normalizeProductBody(input), /stock actual es obligatorio/);
  assert.throws(() => __catalogTest.normalizeProductBody({ ...input, current_stock: 0, minimum_stock: undefined }), /stock mínimo debe ser un entero/);
  assert.throws(() => __catalogTest.normalizeProductBody({ ...input, current_stock: -1 }), /stock actual debe ser un entero/);
  assert.equal(__catalogTest.normalizeProductBody({ ...input, current_stock: 0 }).current_stock, 0);
});

test("discount quotes apply the first category/brand rule, then allocate a general rule by largest remainder", () => {
  const products = [
    { id: "b", name: "Brand item", price_clp: 100, category_id: "c1", brand_id: "b1" },
    { id: "a", name: "General item", price_clp: 100, category_id: "c2", brand_id: "b2" },
  ];
  const quote = calculateSaleQuote({
    cart: products.map(({ id }) => ({ product_id: id, quantity: 1 })),
    products,
    discountRules: [
      { id: 2, name: "Brand 20", percentage_bp: 2000, scope: "BRAND", brand_id: "b1", active: 1 },
      { id: 1, name: "Category 10", percentage_bp: 1000, scope: "CATEGORY", category_id: "c1", active: 1 },
      { id: 3, name: "General 10", percentage_bp: 1000, scope: "GENERAL", active: 1 },
    ],
    discounts: { general_rule_id: 3 },
  });
  assert.equal(quote.subtotal_clp, 200);
  assert.equal(quote.discount_clp, 38);
  assert.equal(quote.total_clp, 162);
  assert.equal(quote.items[0].discount_clp, 28);
  assert.equal(quote.items[0].discount_percentage_bp, 2800);
  assert.equal(quote.items[1].discount_clp, 10);
  assert.equal(quote.iva_clp, 26);

  const tied = calculateSaleQuote({
    cart: [{ product_id: "z", quantity: 1 }, { product_id: "a", quantity: 1 }],
    products: [{ id: "z", price_clp: 1 }, { id: "a", price_clp: 1 }],
    discounts: { percentage: "50" },
    isAdmin: true,
  });
  assert.equal(tied.discount_clp, 1);
  assert.equal(tied.items.find((line) => line.product_id === "a").discount_clp, 1);
  assert.equal(tied.items.find((line) => line.product_id === "z").discount_clp, 0);
});

test("excluded products receive neither automatic nor general discounts; manual discounts are admin-only", () => {
  const products = [
    { id: "p1", price_clp: 100, category_id: "c1", brand_id: null },
    { id: "p2", price_clp: 100, category_id: "c1", brand_id: null },
  ];
  const args = {
    cart: products.map(({ id }) => ({ product_id: id, quantity: 1 })),
    products,
    discountRules: [
      { id: 1, name: "Category", percentage_bp: 2500, scope: "CATEGORY", category_id: "c1", active: 1 },
    ],
    discounts: { percentage: "10", excluded_product_ids: ["p1"] },
  };
  assert.throws(() => calculateSaleQuote(args), { status: 403 });
  const quote = calculateSaleQuote({ ...args, isAdmin: true });
  assert.equal(quote.items.find((line) => line.product_id === "p1").discount_clp, 0);
  assert.equal(quote.items.find((line) => line.product_id === "p1").discount_omitted, true);
  assert.equal(quote.items.find((line) => line.product_id === "p2").discount_clp, 33);
  assert.throws(() => calculateSaleQuote({
    ...args,
    isAdmin: true,
    discounts: { amount: "201" },
  }), /supera el subtotal/);
  assert.throws(() => calculateSaleQuote({
    ...args,
    isAdmin: true,
    discounts: { general_rule_id: "1" },
  }), /regla general seleccionada/);
});

test("discount rules validate percentage bounds and exact scope references", () => {
  assert.equal(__discountTest.rulePercentage("12,5"), 1250);
  assert.throws(() => __discountTest.normalizeRule({
    name: "Bad scope", percentage: 10, scope: "CATEGORY",
  }), /Selecciona la categoría/);
  assert.throws(() => __discountTest.normalizeRule({
    name: "Bad percent", percentage: 100.01, scope: "GENERAL",
  }), /entre 1 y 100/);
  assert.throws(() => __discountTest.normalizeRule({
    name: "Bad reference", percentage: 10, scope: "BRAND", brand_id: "brand", category_id: "category",
  }), /categoría solo/);
});

test("payments preserve split tender, cash received/change, and card details", () => {
  const result = resolvePayments(10000, [
    { medio: "tarjeta", monto: "4000", tipo_tarjeta: "debito", codigo_autorizacion: "0099" },
    { medio: "transferencia", monto: 1000 },
    { medio: "efectivo", monto: 6000 },
    { medio: "efectivo", monto: 1000 },
  ]);
  assert.deepEqual(result, {
    payments: [
      { medium: "tarjeta", amount_clp: 4000, amount_received_clp: null, card_type: "debito", authorization_code: "0099" },
      { medium: "transferencia", amount_clp: 1000, amount_received_clp: null, card_type: "", authorization_code: "" },
      { medium: "efectivo", amount_clp: 5000, amount_received_clp: 7000, card_type: "", authorization_code: "" },
    ],
    change_clp: 2000,
  });
  assert.deepEqual(resolvePayments(0, []), { payments: [], change_clp: 0 });
});

test("payments reject invalid amounts, insufficient tender, excess non-cash, and cash after exact tender", () => {
  for (const payment of [
    { medio: "efectivo", monto: 0 },
    { medio: "efectivo", monto: 1.5 },
    { medio: "efectivo", monto: true },
    { medio: "tarjeta", monto: 100, tipo_tarjeta: "hipotecario" },
    { medio: "efectivo", monto: 100, codigo_autorizacion: "A1" },
    { medio: "tarjeta", monto: 100, codigo_autorizacion: "x".repeat(31) },
  ]) assert.throws(() => resolvePayments(100, [payment]));
  assert.throws(() => resolvePayments(100, [{ medio: "efectivo", monto: 99 }]), /no alcanza/);
  assert.throws(() => resolvePayments(100, [{ medio: "tarjeta", monto: 101 }]), /superar el total/);
  assert.throws(() => resolvePayments(100, [
    { medio: "tarjeta", monto: 100 }, { medio: "efectivo", monto: 1 },
  ]), /corresponde agregar efectivo/);
  assert.throws(() => resolvePayments(100, []), /registrar al menos un pago/);
});

test("cashier product search does not disclose catalog cost fields", async () => {
  const statements = [];
  const env = {
    DB: {
      prepare(sql) {
        statements.push(sql);
        return { bind() { return { all: async () => ({ results: [] }) }; } };
      },
    },
  };
  await handleCatalogRoute(new Request("https://pos.example/api/products?q=book"), env, { id: "c1", role: "cashier" });
  assert.doesNotMatch(statements[0].split(" FROM ")[0], /cost_price_clp|supplier_id|minimum_stock/);
  statements.length = 0;
  await handleCatalogRoute(new Request("https://pos.example/api/products?q=book"), env, { id: "a1", role: "admin" });
  assert.match(statements[0], /cost_price_clp/);
  assert.match(statements[0], /supplier_id/);
});
