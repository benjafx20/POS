import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const SCRIPT = new URL("../public/customer-screen.js", import.meta.url);

class Element {
  constructor(hidden = false) {
    this.hidden = hidden;
    this.textContent = "";
    this.children = [];
    this.listeners = {};
  }

  addEventListener(type, callback) {
    (this.listeners[type] ??= []).push(callback);
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }
}

function createScreen({ token = null, promotionsStatus = 200 } = {}) {
  const elements = new Map();
  const getElement = (selector) => {
    if (!elements.has(selector)) {
      elements.set(selector, new Element(selector !== "#screen-idle"));
    }
    return elements.get(selector);
  };
  const storage = new Map(token ? [["pos-token", token]] : []);
  const requests = [];
  const sockets = [];
  const timers = new Map();
  const messageListeners = [];
  let nextTimer = 1;

  class FakeWebSocket {
    static OPEN = 1;

    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.listeners = {};
      this.closeCalls = 0;
      sockets.push(this);
    }

    addEventListener(type, callback) {
      (this.listeners[type] ??= []).push(callback);
    }

    close() {
      this.closeCalls += 1;
      this.readyState = 3;
      for (const callback of this.listeners.close ?? []) callback();
    }
  }

  const context = {
    WebSocket: FakeWebSocket,
    document: {
      querySelector: getElement,
      createElement: () => new Element(),
    },
    fetch: async (url, options = {}) => {
      requests.push({ url, options });
      if (url === "/api/promotions") {
        return {
          status: promotionsStatus,
          ok: promotionsStatus >= 200 && promotionsStatus < 300,
          json: async () => ({ promotions: [] }),
        };
      }
      return { status: 200, ok: true, json: async () => ({}) };
    },
    location: { protocol: "https:", host: "pos.example", origin: "https://pos.example" },
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
    window: {
      addEventListener: (type, callback) => {
        if (type === "message") messageListeners.push(callback);
      },
    },
    setTimeout: (callback) => {
      const id = nextTimer++;
      timers.set(id, callback);
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => 0,
    clearInterval() {},
    Intl,
    Map,
    Object,
    Number,
    String,
    Array,
    JSON,
    Promise,
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(SCRIPT, "utf8"), context);

  return {
    elements,
    requests,
    sockets,
    storage,
    message(data, origin = "https://pos.example") {
      for (const listener of messageListeners) listener({ data, origin });
    },
    runNextTimer() {
      const [id, callback] = timers.entries().next().value ?? [];
      if (!callback) return false;
      timers.delete(id);
      callback();
      return true;
    },
    flush: async () => {
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test("no session token means no WebSocket and a visible session-required message", () => {
  const screen = createScreen();

  assert.equal(screen.sockets.length, 0);
  assert.equal(screen.elements.get("#screen-session").hidden, false);
  assert.match(screen.elements.get("#screen-session").textContent, /Abre esta pantalla desde la caja/);
});

test("uses the session token for the WebSocket subprotocol and promotion request", async () => {
  const screen = createScreen({ token: "session-token" });
  await screen.flush();

  assert.equal(screen.sockets.length, 1);
  assert.deepEqual(Array.from(screen.sockets[0].protocols), ["pos-display", "session-token"]);
  const promotionsRequest = screen.requests.find(({ url }) => url === "/api/promotions");
  assert.equal(promotionsRequest.options.headers.authorization, "Bearer session-token");
});

test("a 401 from promotions closes the WebSocket and stops the screen", async () => {
  const screen = createScreen({ token: "expired-token", promotionsStatus: 401 });
  await screen.flush();

  assert.equal(screen.sockets.length, 1);
  assert.equal(screen.sockets[0].closeCalls, 1);
  assert.equal(screen.elements.get("#screen-session").hidden, false);
  assert.match(screen.elements.get("#screen-session").textContent, /La sesión terminó/);
});

test("accepts same-origin token refreshes and reconnects, ignoring other origins", async () => {
  const screen = createScreen({ token: "old-token" });
  await screen.flush();
  const initialSocket = screen.sockets[0];

  screen.message({ type: "pos-token", token: "attacker-token" }, "https://evil.example");
  assert.equal(screen.storage.get("pos-token"), "old-token");
  assert.equal(initialSocket.closeCalls, 0);

  screen.message({ type: "pos-token", token: "new-token" });
  assert.equal(screen.storage.get("pos-token"), "new-token");
  assert.equal(initialSocket.closeCalls, 1);
  await screen.flush();

  // La reconexión pedida por la caja es inmediata y sin pasar por el aviso «Reconectando».
  assert.equal(screen.sockets.length, 2);
  assert.deepEqual(Array.from(screen.sockets[1].protocols), ["pos-display", "new-token"]);
});

test("the same token over an open connection does not close it (no spurious «Reconectando»)", async () => {
  const screen = createScreen({ token: "same-token" });
  await screen.flush();
  const socket = screen.sockets[0];
  socket.readyState = 1;   // abierta
  screen.message({ type: "pos-token", token: "same-token" });
  assert.equal(socket.closeCalls, 0);
  assert.equal(screen.sockets.length, 1);
});
