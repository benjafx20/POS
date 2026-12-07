import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { DisplayRoom, displayTokenFromProtocols, normalizeDisplayState, shouldKeepThanks, THANKS_MS } from "../src/display.js";

const CART = { type: "carrito", items: [{ nombre: "Libro", cantidad: 1, precio: 1000, subtotal: 1000 }], subtotal: 1000, descuento: 0, neto: 840, iva: 160, total: 1000 };
const THANKS = { type: "gracias", total: 1000, vuelto: 0, pagos: [{ medio: "efectivo", monto: 1000 }] };

class FakeState {
  constructor() {
    this.store = new Map();
    this.alarm = null;
    this.sockets = [];
    this.storage = {
      get: async (key) => this.store.get(key),
      put: async (key, value) => { this.store.set(key, value); },
      delete: async (key) => { this.store.delete(key); },
      setAlarm: async (time) => { this.alarm = time; },
      deleteAlarm: async () => { this.alarm = null; },
    };
  }
  getWebSockets() { return this.sockets; }
}
const post = (room, body) => room.fetch(new Request("https://display.internal/state", { method: "POST", body: JSON.stringify(body) }));
const socket = () => ({ messages: [], send(message) { this.messages.push(JSON.parse(message)); } });

test("display state validation bounds items, payments, numbers and types", () => {
  assert.throws(() => normalizeDisplayState({ ...CART, items: Array.from({ length: 101 }, () => CART.items[0]) }), /carrito/);
  assert.throws(() => normalizeDisplayState({ ...CART, items: [{ ...CART.items[0], nombre: "  " }] }), /nombre/);
  assert.throws(() => normalizeDisplayState({ ...CART, items: [{ ...CART.items[0], precio: -1 }] }), /precio/);
  assert.throws(() => normalizeDisplayState({ ...CART, items: [{ ...CART.items[0], cantidad: 1.5 }] }), /cantidad/i);
  assert.throws(() => normalizeDisplayState({ ...CART, total: Number.MAX_SAFE_INTEGER }), /total/);
  assert.throws(() => normalizeDisplayState({ type: "borrar-todo" }), /no está permitido/);
  assert.throws(() => normalizeDisplayState(null), /no es válido/);
  assert.throws(() => normalizeDisplayState([]), /no es válido/);
  const thanks = normalizeDisplayState({ type: "gracias", total: 5, pagos: Array.from({ length: 9 }, () => ({ medio: "efectivo", monto: 1 })) });
  assert.equal(thanks.pagos.length, 5);
  assert.equal(thanks.vuelto, null);
  assert.deepEqual(normalizeDisplayState({ type: "reposo", extra: "ignorado" }), { type: "reposo" });
});

test("only late idle/empty-cart messages are suppressed while thanks is showing", () => {
  assert.equal(shouldKeepThanks({ type: "reposo" }), true);
  assert.equal(shouldKeepThanks({ type: "carrito", items: [] }), true);
  assert.equal(shouldKeepThanks({ type: "carrito", items: [{}] }), false);
  assert.equal(shouldKeepThanks({ type: "pausada" }), false);
  assert.equal(shouldKeepThanks({ type: "gracias" }), false);
});

test("a late idle message cannot overwrite the thank-you state, but a new customer's cart can", async () => {
  const state = new FakeState();
  const viewer = socket();
  state.sockets.push(viewer);
  const room = new DisplayRoom(state);
  await post(room, THANKS);
  assert.equal(state.store.get("display-state").type, "gracias");
  assert.ok(state.alarm > Date.now() && state.alarm <= Date.now() + THANKS_MS);
  const ignored = await (await post(room, { type: "reposo" })).json();
  assert.equal(ignored.ignored, true);
  assert.equal(state.store.get("display-state").type, "gracias");
  await post(room, { ...CART, items: [], subtotal: 0, neto: 0, iva: 0, total: 0 });
  assert.equal(state.store.get("display-state").type, "gracias");
  assert.deepEqual(viewer.messages.map((message) => message.type), ["gracias"]);
  await post(room, CART);
  assert.equal(state.store.get("display-state").type, "carrito");
  assert.equal(state.alarm, null);
  assert.deepEqual(viewer.messages.map((message) => message.type), ["gracias", "carrito"]);
});

test("idle is accepted again after the thank-you window and the alarm returns the screen to idle", async () => {
  const state = new FakeState();
  const viewer = socket();
  state.sockets.push(viewer);
  const room = new DisplayRoom(state);
  await post(room, THANKS);
  state.store.set("thanks-until", Date.now() - 1);
  assert.equal((await (await post(room, { type: "reposo" })).json()).ignored, undefined);
  assert.equal(state.store.get("display-state").type, "reposo");
  await post(room, THANKS);
  await room.alarm();
  assert.equal(state.store.get("display-state").type, "reposo");
  assert.equal(viewer.messages.at(-1).type, "reposo");
  await room.alarm();   // sin agradecimiento pendiente no hace nada
  assert.equal(viewer.messages.length, 4);
});

test("a failing socket does not stop the state from being stored or reaching other screens", async () => {
  const state = new FakeState();
  const broken = { send() { throw new Error("socket cerrado"); } };
  const healthy = socket();
  state.sockets.push(broken, healthy);
  const originalError = console.error;
  console.error = () => {};
  try { await post(new DisplayRoom(state), CART); } finally { console.error = originalError; }
  assert.equal(state.store.get("display-state").type, "carrito");
  assert.equal(healthy.messages.length, 1);
});

// ---- rutas del Worker: autenticación, roles y degradación segura ----
function workerEnvironment({ role = "cashier", display } = {}) {
  const audits = [];
  const db = { prepare(sql) {
    let values = [];
    const statement = {
      bind(...args) { values = args; return statement; },
      async first() { return sql.includes("FROM sessions") && role ? { id: 1, username: "caja", display_name: "Caja", role } : null; },
      async all() { return { results: [] }; },
      async run() { if (sql.startsWith("INSERT INTO audit_events")) audits.push(values); return { success: true }; },
    };
    return statement;
  } };
  const assets = { paths: [], fetch(request) { this.paths.push(new URL(request.url).pathname); return new Response("asset"); } };
  return { env: { DB: db, ASSETS: assets, ...(display ? { DISPLAY: display } : {}) }, audits, assets };
}
const TOKEN = "A".repeat(43);
const call = (env, path, init = {}) => worker.fetch(new Request(`https://pos.test${path}`, {
  ...init, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(init.headers ?? {}) },
}), env);
const okDisplay = (calls = []) => ({ idFromName: () => "room", get: () => ({ fetch: async (url, init) => { calls.push({ url, body: init?.body }); return new Response("{}"); } }) });

test("updating the customer screen requires a session and a cashier/admin role", async () => {
  const anonymous = workerEnvironment({ role: null, display: okDisplay() });
  assert.equal((await call(anonymous.env, "/api/display/state", { method: "POST", body: JSON.stringify(CART) })).status, 401);
  const stranger = workerEnvironment({ role: "visitor", display: okDisplay() });
  assert.equal((await call(stranger.env, "/api/display/state", { method: "POST", body: JSON.stringify(CART) })).status, 403);
  const calls = [];
  const cashier = workerEnvironment({ role: "cashier", display: okDisplay(calls) });
  assert.equal((await call(cashier.env, "/api/display/state", { method: "POST", body: JSON.stringify(CART) })).status, 200);
  assert.equal(calls.length, 1);
});

test("a display failure returns a controlled error instead of an exception", async () => {
  const broken = { idFromName: () => "room", get: () => ({ fetch: async () => { throw new Error("DO caído"); } }) };
  const { env } = workerEnvironment({ display: broken });
  const response = await call(env, "/api/display/state", { method: "POST", body: JSON.stringify(CART) });
  assert.equal(response.status, 503);
  assert.match((await response.json()).detalle, /pantalla/);
  const notOk = { idFromName: () => "room", get: () => ({ fetch: async () => new Response("x", { status: 500 }) }) };
  assert.equal((await call(workerEnvironment({ display: notOk }).env, "/api/display/state", { method: "POST", body: JSON.stringify(CART) })).status, 503);
  const missing = workerEnvironment();
  assert.equal((await call(missing.env, "/api/display/state", { method: "POST", body: JSON.stringify(CART) })).status, 503);
});

test("invalid display bodies are rejected before reaching the Durable Object", async () => {
  const calls = [];
  const { env } = workerEnvironment({ display: okDisplay(calls) });
  for (const body of ["no es json", JSON.stringify({ type: "otro" }), JSON.stringify({ ...CART, total: -5 })]) {
    assert.equal((await call(env, "/api/display/state", { method: "POST", body })).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("cart updates are not audited (write volume) while other display states are", async () => {
  const environment = workerEnvironment({ display: okDisplay() });
  await call(environment.env, "/api/display/state", { method: "POST", body: JSON.stringify(CART) });
  assert.equal(environment.audits.length, 0);
  await call(environment.env, "/api/display/state", { method: "POST", body: JSON.stringify(THANKS) });
  assert.equal(environment.audits.length, 1);
});

test("only the static page is public: the socket and promotions list need a session, and promotion administration stays disabled without R2", async () => {
  const { env, assets } = workerEnvironment({ role: null });
  const page = await worker.fetch(new Request("https://pos.test/customer-screen.html"), env);
  assert.equal(page.status, 200, "la página estática (sin datos) es pública");
  assert.deepEqual(assets.paths, ["/customer-screen.html"]);
  const ws = (headers) => worker.fetch(new Request("https://pos.test/api/display/ws", { headers: { upgrade: "websocket", ...headers } }), env);
  assert.equal((await ws({})).status, 401, "sin token");
  assert.equal((await ws({ "sec-websocket-protocol": "pos-display" })).status, 401, "sin token en el subprotocolo");
  assert.equal((await ws({ "sec-websocket-protocol": "pos-display, token-invalido-pero-con-largo-suficiente" })).status, 401, "token que no corresponde a una sesión");
  assert.equal((await worker.fetch(new Request("https://pos.test/api/promotions"), env)).status, 401);
  assert.equal((await worker.fetch(new Request("https://pos.test/api/promotions/admin"), env)).status, 401);
  const asCashier = workerEnvironment({ role: "cashier" });
  assert.equal((await call(asCashier.env, "/api/promotions/admin")).status, 403);
  assert.equal((await call(asCashier.env, "/api/promotions/admin", { method: "POST", body: "{}" })).status, 403);
  assert.equal((await call(asCashier.env, "/api/promotions")).status, 200, "el cajero con sesión sí ve las promociones");
  const asAdmin = workerEnvironment({ role: "admin" });
  const adminList = await call(asAdmin.env, "/api/promotions/admin");
  assert.equal(adminList.status, 503);
  assert.match((await adminList.json()).detalle, /desactivada/);
});

test("the socket accepts the session token as a subprotocol, checks the role and then needs the Durable Object", async () => {
  const wsWith = (environment, token = TOKEN) => worker.fetch(new Request("https://pos.test/api/display/ws", { headers: { upgrade: "websocket", "sec-websocket-protocol": `pos-display, ${token}` } }), environment);
  assert.equal((await wsWith(workerEnvironment({ role: "cashier" }).env)).status, 503, "sesión válida pero sin Durable Object configurado");
  assert.equal((await wsWith(workerEnvironment({ role: "visitor" }).env)).status, 403, "rol sin permiso");
  const forwarded = [];
  const display = { idFromName: () => "room", get: () => ({ fetch: async (url, init) => { forwarded.push(init?.headers?.upgrade ?? new Headers(init?.headers).get("upgrade")); return new Response("ok"); } }) };
  assert.equal((await wsWith(workerEnvironment({ role: "admin", display }).env)).status, 200);
  assert.equal(forwarded.length, 1);
});

test("displayTokenFromProtocols extracts only well-formed session tokens", () => {
  const token = "A".repeat(43);
  assert.equal(displayTokenFromProtocols(`pos-display, ${token}`), token);
  assert.equal(displayTokenFromProtocols(`${token},pos-display`), token);
  for (const malo of [null, "", "pos-display", token, "otro, " + token, "pos-display, corto", "pos-display, " + "ñ".repeat(30), "pos-display, " + "A".repeat(300)]) {
    assert.equal(displayTokenFromProtocols(malo), null, String(malo).slice(0, 30));
  }
});
