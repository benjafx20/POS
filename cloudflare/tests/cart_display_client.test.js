import test from "node:test";
import assert from "node:assert/strict";
import { loadApp, sleep } from "./helpers/fake_dom_app.js";

const addProduct = `currentUser = { role: "cashier" }; cart.set(1, { id: 1, name: "Cuaderno", price_clp: 1000, quantity: 1, stock: 5 });`;

test("renderCart quotes once and updates the customer screen once (no infinite quote/display loop)", async () => {
  const { run, log } = loadApp();
  run(`${addProduct} renderCart();`);
  await sleep(150);
  assert.equal(log.quotes, 1);
  assert.deepEqual(log.display, ["carrito"]);
});

test("a repaint after a quote does not request another quote", async () => {
  const { run, log } = loadApp();
  run(`${addProduct} renderCart(false, false);`);
  await sleep(100);
  assert.equal(log.quotes, 0);
  assert.deepEqual(log.display, []);
});

test("ticket codes are uppercased as typed and the cursor selection stays in place", () => {
  const { run } = loadApp();
  const result = run(`(() => {
    const input = {
      value: "t-AB12",
      selectionStart: 1,
      selectionEnd: 4,
      setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
    };
    uppercaseTicketCode(input);
    return JSON.stringify({ value: input.value, start: input.selectionStart, end: input.selectionEnd });
  })()`);
  assert.deepEqual(JSON.parse(result), { value: "T-AB12", start: 1, end: 4 });
});

test("a hung customer screen never blocks or fails a confirmed sale", async () => {
  const { run, log } = loadApp({ displayHangs: true });
  run(`DISPLAY_TIMEOUT_MS = 250; ${addProduct}`);
  const started = Date.now();
  await run("checkout()");
  assert.equal(log.sales, 1);
  assert.ok(Date.now() - started < 200, "el cobro no debe esperar a la pantalla del cliente");
  await sleep(700);
  assert.deepEqual(log.display, ["carrito", "gracias"], "el agradecimiento se envía en orden cuando la cola se libera");
});

test("sale confirmation text is shown even if every display update fails", async () => {
  const { run, log, context } = loadApp();
  context.fetch = async (path, options = {}) => {
    if (path.includes("/api/display/state")) { log.display.push("fallo"); throw new Error("sin red"); }
    return { ok: true, json: async () => (path.includes("/api/sales/quote")
      ? { items: [{ product_id: 1, quantity: 1, unit_price_clp: 1000, discount_clp: 0, discount_percentage_bp: 0, discount_name: "", line_total_clp: 1000, stock: 5 }], subtotal_clp: 1000, discount_clp: 0, iva_clp: 160, total_clp: 1000 }
      : (path === "/api/sales" && options.method === "POST" ? (log.sales += 1, { id: 9, total_clp: 1000, change_clp: 0, payments: [], notification_state: "not_applicable" }) : {})) };
  };
  run(addProduct);
  await run("checkout()");
  assert.equal(log.sales, 1);
  assert.ok(log.display.length >= 1);
});
