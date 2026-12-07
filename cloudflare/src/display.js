import { recordAudit } from "./audit.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, detail) => json({ detalle: detail }, status);
const MAX_ITEMS = 100;
export const THANKS_MS = 8_000;
export const DISPLAY_SUBPROTOCOL = "pos-display";

/** El navegador no puede enviar cabeceras propias en un WebSocket: el token de sesión viaja como segundo subprotocolo
 *  («Sec-WebSocket-Protocol: pos-display, <token>»). Devuelve el token o null. */
export function displayTokenFromProtocols(header) {
  const protocols = String(header ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (!protocols.includes(DISPLAY_SUBPROTOCOL)) return null;
  const token = protocols.find((item) => item !== DISPLAY_SUBPROTOCOL);
  return token && /^[A-Za-z0-9_-]{20,200}$/.test(token) ? token : null;
}
const MAX_PRICE = 9_000_000_000;

function integer(value, label, maximum = MAX_PRICE) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new Error(`${label} no es válido.`);
  }
  return value;
}

export function normalizeDisplayState(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("El estado de pantalla no es válido.");
  if (body.type === "reposo") return { type: "reposo" };
  if (body.type === "gracias") {
    return {
      type: "gracias",
      total: integer(body.total, "El total"),
      vuelto: body.vuelto == null ? null : integer(body.vuelto, "El vuelto"),
      pagos: Array.isArray(body.pagos) ? body.pagos.slice(0, 5).map((payment) => ({
        medio_display: String(payment?.medio_display ?? payment?.medio ?? "").slice(0, 40),
        monto: integer(payment?.monto, "El monto del pago"),
        monto_entregado: payment?.monto_entregado == null ? null : integer(payment.monto_entregado, "El monto recibido"),
      })) : [],
    };
  }
  if (body.type === "carrito") {
    if (!Array.isArray(body.items) || body.items.length > MAX_ITEMS) throw new Error("El carrito de pantalla no es válido.");
    const items = body.items.map((item) => {
      const name = typeof item?.nombre === "string" ? item.nombre.trim() : "";
      if (!name) throw new Error("El carrito contiene un nombre inválido.");
      return {
        nombre: name.slice(0, 180),
        cantidad: integer(item?.cantidad, "La cantidad", 9999),
        precio: integer(item?.precio, "El precio"),
        descuento: integer(item?.descuento ?? 0, "El descuento"),
        descuento_porcentaje: String(item?.descuento_porcentaje ?? "0").slice(0, 10),
        descuento_nombre: String(item?.descuento_nombre ?? "").slice(0, 120),
        subtotal: integer(item?.subtotal, "El subtotal"),
      };
    });
    return {
      type: "carrito",
      estado: "activa",
      items,
      subtotal: integer(body.subtotal, "El subtotal"),
      descuento: integer(body.descuento, "El descuento"),
      neto: integer(body.neto, "El neto"),
      iva: integer(body.iva, "El IVA"),
      total: integer(body.total, "El total"),
    };
  }
  if (body.type === "pausada") {
    return {
      type: "pausada",
      n_items: integer(body.n_items, "La cantidad de productos", 9999),
      hora: typeof body.hora === "string" ? body.hora.slice(0, 30) : "",
    };
  }
  throw new Error("El tipo de estado de pantalla no está permitido.");
}

/** Durante el agradecimiento se ignoran los avisos tardíos de «reposo» o de carrito vacío (los que genera limpiar el carrito
 *  después de una venta); un carrito con productos (cliente nuevo) o una pausa sí lo reemplazan. */
export function shouldKeepThanks(state) {
  return state.type === "reposo" || (state.type === "carrito" && state.items.length === 0);
}

async function displayRoom(env) {
  if (!env.DISPLAY) throw Object.assign(new Error("La pantalla en tiempo real no está configurada."), { status: 503 });
  const id = env.DISPLAY.idFromName("customer-screen");
  return env.DISPLAY.get(id);
}

export async function handleDisplayRoute(request, env, staff = null) {
  const url = new URL(request.url);
  if (url.pathname === "/api/display/ws" && request.method === "GET") {
    if (!staff) return fail(401, "Debes iniciar sesión para ver la pantalla del cliente.");
    if (!["admin", "cashier"].includes(staff.role)) return fail(403, "Este usuario no puede ver la pantalla del cliente.");
    try {
      return await (await displayRoom(env)).fetch("https://display.internal/ws", {
        headers: { upgrade: request.headers.get("upgrade") ?? "" },
      });
    } catch (error) {
      return fail(error.status || 503, error.status ? error.message : "No se pudo conectar con la pantalla.");
    }
  }
  if (url.pathname !== "/api/display/state" || request.method !== "POST") return null;
  if (!staff) return fail(401, "Debes iniciar sesión para actualizar la pantalla.");
  if (!["admin", "cashier"].includes(staff.role)) return fail(403, "Este usuario no puede actualizar la pantalla del cliente.");
  let state;
  try { state = normalizeDisplayState(await request.json()); } catch (error) { return fail(400, error.message || "El cuerpo JSON no es válido."); }
  try {
    const response = await (await displayRoom(env)).fetch("https://display.internal/state", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(state),
    });
    if (!response.ok) return fail(503, "No se pudo actualizar la pantalla del cliente.");
    // Los cambios de carrito son muy frecuentes: no se auditan (cada uno sería una escritura en D1). Sí se auditan los demás estados.
    if (state.type !== "carrito") await recordAudit(env.DB, request, staff, "pantalla_actualizada", "customer-screen", { type: state.type });
    return json({ ok: true });
  } catch (error) {
    return fail(error.status || 503, error.status ? error.message : "No se pudo actualizar la pantalla del cliente.");
  }
}

export class DisplayRoom {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/ws") {
      if (request.headers.get("upgrade") !== "websocket") return new Response("WebSocket requerido", { status: 426 });
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      const current = await this.state.storage.get("display-state") ?? { type: "reposo" };
      pair[1].send(JSON.stringify(current));
      return new Response(null, { status: 101, webSocket: pair[0], headers: { "Sec-WebSocket-Protocol": DISPLAY_SUBPROTOCOL } });
    }
    if (url.pathname === "/state" && request.method === "POST") {
      const current = normalizeDisplayState(await request.json());
      const previous = await this.state.storage.get("display-state");
      const thanksUntil = (await this.state.storage.get("thanks-until")) ?? 0;
      if (previous?.type === "gracias" && Date.now() < thanksUntil && shouldKeepThanks(current)) {
        return json({ ok: true, ignored: true });   // no se pisa el agradecimiento con un aviso tardío
      }
      await this.state.storage.put("display-state", current);
      if (current.type === "gracias") {
        await this.state.storage.put("thanks-until", Date.now() + THANKS_MS);
        await this.state.storage.setAlarm(Date.now() + THANKS_MS);
      } else {
        await this.state.storage.delete("thanks-until");
        await this.state.storage.deleteAlarm();
      }
      for (const socket of this.state.getWebSockets()) {
        try { socket.send(JSON.stringify(current)); } catch (error) { console.error("Display broadcast failed", error); }
      }
      return json({ ok: true });
    }
    if (url.pathname === "/state" && request.method === "GET") {
      return json(await this.state.storage.get("display-state") ?? { type: "reposo" });
    }
    return fail(404, "Ruta de pantalla no encontrada.");
  }

  async alarm() {
    const current = await this.state.storage.get("display-state");
    if (current?.type !== "gracias") return;
    const idle = { type: "reposo" };
    await this.state.storage.put("display-state", idle);
    await this.state.storage.delete("thanks-until");
    for (const socket of this.state.getWebSockets()) {
      try { socket.send(JSON.stringify(idle)); } catch (error) { console.error("Display reset failed", error); }
    }
  }

  webSocketMessage() {}
}
