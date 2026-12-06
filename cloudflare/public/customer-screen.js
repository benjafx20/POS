const $ = (selector) => document.querySelector(selector);
const money = (value) => new Intl.NumberFormat("es-CL", {
  style: "currency",
  currency: "CLP",
  maximumFractionDigits: 0,
}).format(value ?? 0);
const sections = {
  reposo: $("#screen-idle"),
  carrito: $("#screen-cart"),
  pausada: $("#screen-paused"),
  gracias: $("#screen-thanks"),
};
let promotions = [];
let promotionIndex = 0;
let promotionTimer = null;
let socket = null;
let retryTimer = null;

function showState(state) {
  const type = sections[state?.type] ? state.type : "reposo";
  for (const [name, element] of Object.entries(sections)) element.hidden = name !== type;
  $("#screen-reconnecting").hidden = socket?.readyState === WebSocket.OPEN;
  if (type === "carrito") renderCart(state);
  if (type === "gracias") renderThanks(state);
  if (type === "reposo") startPromotions();
  else stopPromotions();
  announce(type, state);
}

const TOKEN_KEY = "pos-token";
let sessionEnded = false;
const sessionToken = () => sessionStorage.getItem(TOKEN_KEY);

/** Detiene la pantalla y explica que hay que abrirla desde la caja con la sesión iniciada. */
function showSessionRequired(message) {
  sessionEnded = true;
  clearTimeout(retryTimer);
  stopPromotions();
  if (socket) { try { socket.close(); } catch { /* ya cerrado */ } }
  $("#screen-session").textContent = message;
  $("#screen-session").hidden = false;
  $("#screen-reconnecting").hidden = true;
}

let lastAnnouncement = "";
/** Anuncia los cambios importantes a los lectores de pantalla (región aria-live), sin repetir el mismo mensaje. */
function announce(type, state) {
  const messages = {
    carrito: `Total a pagar ${money(state.total)}. ${(state.items ?? []).length} productos.`,
    pausada: "Compra pausada.",
    gracias: `Gracias por su compra. Total pagado ${money(state.total)}.`,
    reposo: "",
  };
  const text = messages[type] ?? "";
  if (text === lastAnnouncement) return;
  lastAnnouncement = text;
  $("#screen-announcer").textContent = text;
}

function renderCart(state) {
  const list = $("#screen-items");
  list.replaceChildren();
  for (const item of state.items ?? []) {
    const row = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = item.nombre;
    const subtotal = document.createElement("strong");
    subtotal.textContent = money(item.subtotal);
    const detail = document.createElement("small");
    detail.textContent = `${item.cantidad} × ${money(item.precio)}${item.descuento ? ` · Descuento ${money(item.descuento)}` : ""}`;
    row.append(name, subtotal, detail);
    list.append(row);
  }
  $("#screen-total").textContent = money(state.total);
  $("#screen-subtotal").textContent = money(state.subtotal);
  $("#screen-discount").textContent = money(state.descuento);
  $("#screen-net").textContent = money(state.neto);
  $("#screen-vat").textContent = money(state.iva);
}

function renderThanks(state) {
  $("#screen-thanks-total").textContent = money(state.total);
  const payments = $("#screen-payments");
  payments.replaceChildren();
  for (const payment of state.pagos ?? []) {
    const medium = document.createElement("dt");
    medium.textContent = payment.medio_display;
    const amount = document.createElement("dd");
    amount.textContent = money(payment.monto);
    payments.append(medium, amount);
  }
  const change = $("#screen-change");
  change.textContent = state.vuelto ? `Vuelto: ${money(state.vuelto)}` : "";
}

function showPromotion(promotion) {
  const frame = $("#promotion-frame");
  frame.replaceChildren();
  if (!promotion) {
    const copy = document.createElement("div");
    copy.id = "promotion-copy";
    const title = document.createElement("h1");
    title.textContent = "Librería Punto Aparte";
    const subtitle = document.createElement("p");
    subtitle.textContent = "Estamos listos para atenderte.";
    copy.append(title, subtitle);
    frame.append(copy);
    return;
  }
  const media = document.createElement(promotion.file_type === "video" ? "video" : "img");
  media.id = "promotion-media";
  media.src = promotion.url;
  if (promotion.file_type === "video") {
    media.autoplay = true;
    media.muted = true;
    media.loop = true;
    media.playsInline = true;
  } else {
    media.alt = promotion.title;
  }
  frame.append(media);
  const caption = document.createElement("div");
  caption.id = "promotion-caption";
  const title = document.createElement("strong");
  title.textContent = promotion.title;
  caption.append(title);
  if (promotion.subtitle || promotion.validity) {
    const detail = document.createElement("span");
    detail.textContent = [promotion.subtitle, promotion.validity].filter(Boolean).join(" · ");
    caption.append(detail);
  }
  frame.append(caption);
}

async function loadPromotions() {
  if (sessionEnded) return;
  const token = sessionToken();
  if (!token) { showSessionRequired("Abre esta pantalla desde la caja, con la sesión iniciada."); return; }
  try {
    const response = await fetch("/api/promotions", { cache: "no-store", headers: { authorization: `Bearer ${token}` } });
    if (response.status === 401) { showSessionRequired("La sesión terminó. Vuelve a abrir esta pantalla desde la caja."); return; }
    if (!response.ok) throw new Error("No se pudieron cargar las promociones.");
    const data = await response.json();
    promotions = data.promotions ?? [];
    promotionIndex = 0;
    if (sections.reposo.hidden === false) showPromotion(promotions[0]);
    startPromotions();
  } catch {
    promotions = [];
    showPromotion(null);
  }
}

function startPromotions() {
  stopPromotions();
  if (sections.reposo.hidden || promotions.length < 2) {
    if (!sections.reposo.hidden) showPromotion(promotions[0]);
    return;
  }
  showPromotion(promotions[promotionIndex]);
  const duration = Math.max(1, Number(promotions[promotionIndex]?.duration_seconds) || 10);
  promotionTimer = setTimeout(() => {
    promotionIndex = (promotionIndex + 1) % promotions.length;
    startPromotions();
  }, duration * 1000);
}

function stopPromotions() {
  if (promotionTimer) clearTimeout(promotionTimer);
  promotionTimer = null;
}

/** Tras una desconexión: si la sesión sigue vigente se reintenta; si terminó, se avisa y se detiene. */
async function retryOrEnd() {
  $("#screen-reconnecting").hidden = false;
  try {
    const response = await fetch("/api/auth/me", { cache: "no-store", headers: { authorization: `Bearer ${sessionToken()}` } });
    if (response.status === 401) { showSessionRequired("La sesión terminó. Vuelve a abrir esta pantalla desde la caja."); return; }
  } catch { /* sin red: se reintenta igual */ }
  if (!sessionEnded) retryTimer = setTimeout(connect, 2000);
}

function connect() {
  clearTimeout(retryTimer);
  if (sessionEnded) return;
  const token = sessionToken();
  if (!token) { showSessionRequired("Abre esta pantalla desde la caja, con la sesión iniciada."); return; }
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  // El navegador no permite cabeceras propias en un WebSocket: el token viaja como segundo subprotocolo.
  socket = new WebSocket(`${protocol}//${location.host}/api/display/ws`, ["pos-display", token]);
  socket.addEventListener("open", () => { $("#screen-reconnecting").hidden = true; });
  socket.addEventListener("message", (event) => {
    try { showState(JSON.parse(event.data)); } catch { /* malformed messages are ignored */ }
  });
  socket.addEventListener("close", () => { void retryOrEnd(); });
  socket.addEventListener("error", () => socket.close());
}

// La caja (ventana que abrió esta pantalla) puede enviar un token nuevo si volvió a iniciar sesión.
window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.data?.type !== "pos-token" || typeof event.data.token !== "string") return;
  sessionStorage.setItem(TOKEN_KEY, event.data.token);
  sessionEnded = false;
  $("#screen-session").hidden = true;
  void loadPromotions();
  if (socket && socket.readyState <= 1) socket.close(); else connect();
});

loadPromotions();
setInterval(loadPromotions, 120_000);
connect();
