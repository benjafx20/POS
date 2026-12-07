// Carga public/app.js en un contexto aislado con un DOM falso para probar la lógica del carrito y del cobro sin navegador.
import fs from "node:fs";
import vm from "node:vm";

const APP = new URL("../../public/app.js", import.meta.url);

function makeElement() {
  const store = {
    classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    dataset: {}, style: {}, value: "", textContent: "", hidden: false, checked: false, disabled: false, files: [],
  };
  return new Proxy(function element() {}, {
    get(_target, key) {
      if (key === Symbol.iterator) return function* empty() {};
      if (key === Symbol.toPrimitive) return () => "";
      if (key in store) return store[key];
      return () => makeElement();
    },
    set(_target, key, value) { store[key] = value; return true; },
    apply() { return makeElement(); },
  });
}

export function loadApp({ displayHangs = false, maxQuotes = 80 } = {}) {
  const log = { quotes: 0, display: [], sales: 0 };
  const context = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, URL, URLSearchParams, Intl, Map, Set, Promise,
    JSON, Number, String, Array, Object, Date, Math, AbortSignal, Error, crypto: globalThis.crypto,
    FormData: class {}, WebSocket: class {},
    document: {
      querySelector: () => makeElement(), querySelectorAll: () => [], createElement: () => makeElement(), createTextNode: () => makeElement(),
      addEventListener() {}, getElementById: () => makeElement(), body: makeElement(),
    },
    window: { addEventListener() {}, prompt: () => null, confirm: () => true },
    location: { href: "" }, navigator: {},
    sessionStorage: { getItem: () => "token", setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async (path, options = {}) => {
      if (path.includes("/api/sales/quote")) {
        log.quotes += 1;
        if (log.quotes > maxQuotes) throw new Error("Demasiadas cotizaciones: posible bucle");
        return { ok: true, json: async () => ({
          items: [{ product_id: 1, quantity: 1, unit_price_clp: 1000, discount_clp: 0, discount_percentage_bp: 0, discount_name: "", line_total_clp: 1000, stock: 5 }],
          subtotal_clp: 1000, discount_clp: 0, iva_clp: 160, total_clp: 1000,
        }) };
      }
      if (path.includes("/api/display/state")) {
        log.display.push(JSON.parse(options.body).type);
        if (displayHangs) return new Promise((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(options.signal.reason)));
        return { ok: true, json: async () => ({ ok: true }) };
      }
      if (path === "/api/sales" && options.method === "POST") {
        log.sales += 1;
        return { ok: true, json: async () => ({ id: 7, total_clp: 1000, change_clp: 0, payments: [], notification_state: "not_applicable" }) };
      }
      return { ok: true, json: async () => ({}) };
    },
  };
  context.window.document = context.document;
  context.window.AbortSignal = AbortSignal;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(APP, "utf8"), context);
  return { context, log, run: (code) => vm.runInContext(code, context) };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
