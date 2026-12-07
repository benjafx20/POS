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
let reconnectingOnPurpose = false;   // reconexión pedida por la caja con un token nuevo: no se muestra «Reconectando»

function showState(state) {
  const type = sections[state?.type] ? state.type : "reposo";
  for (const [name, element] of Object.entries(sections)) element.hidden = name !== type;
  $("#screen-reconnecting").hidden = socket?.readyState === WebSocket.OPEN;
  if (type === "carrito") renderCart(state);
  if (type === "pausada") renderPaused(state);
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

function cell(className, text) {
  const element = document.createElement("span");
  element.className = className;
  element.textContent = text;
  return element;
}

/**
 * La pantalla del cliente no se maneja a mano: nunca debe necesitar scroll.
 * Se prueba de menos a más apretado hasta que todo cabe:
 *   1 columna (letra normal → compacta) → 2 columnas lado a lado → 3 columnas (letra más chica, nombre en 1 línea al final).
 * Solo si ni con 3 columnas caben, se ocultan los más antiguos y arriba se avisa «+N productos más».
 * El total y el desglose están en su propio panel y siempre quedan a la vista.
 */
const LAYOUTS = [
  { cols: 1, density: "" },
  { cols: 1, density: "compact" },
  { cols: 2, density: "compact" },
  { cols: 2, density: "dense" },
  { cols: 3, density: "dense" },
  { cols: 3, density: "tiny" },
];
function cartOverflows(list) {
  return list.scrollHeight > list.clientHeight + 1 || list.scrollWidth > list.clientWidth + 1;
}
function applyLayout(list, layout) {
  list.dataset.density = layout.density;
  list.dataset.cols = String(layout.cols);
  $("#screen-cart").dataset.cols = String(layout.cols);
}
function fitCartItems() {
  const list = $("#screen-items");
  if (!list || $("#screen-cart").hidden) return;
  list.querySelector(".cart-more")?.remove();
  const rows = [...list.querySelectorAll(".cart-item")];
  for (const row of rows) row.hidden = false;
  for (const layout of LAYOUTS) {
    applyLayout(list, layout);
    if (!cartOverflows(list)) return;
  }
  // Ni con 3 columnas caben: se ocultan los más antiguos y se avisa cuántos hay.
  const more = document.createElement("li");
  more.className = "cart-more";
  list.prepend(more);
  let hidden = 0;
  for (const row of rows) {
    if (!cartOverflows(list) || hidden >= rows.length - 1) break;
    row.hidden = true;
    hidden += 1;
    more.textContent = `+${hidden} ${hidden === 1 ? "producto más" : "productos más"} (ya están en su compra y en el total)`;
  }
  if (!hidden) more.remove();
}
document.fonts?.addEventListener?.("loadingdone", fitCartItems);
let fitTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(fitCartItems, 120);
});

/** Igual que la referencia: producto · ×cantidad · precio unitario · descuento (% y monto) · subtotal. */
function renderCart(state) {
  const list = $("#screen-items");
  list.replaceChildren();
  for (const item of state.items ?? []) {
    const row = document.createElement("li");
    row.className = "cart-item";
    const discount = Number(item.descuento) || 0;
    const percentage = Number(item.descuento_porcentaje) || 0;
    const discountCell = cell(`item-discount${discount > 0 ? " has-discount" : ""}`,
      discount > 0 ? `${percentage ? `${percentage}%\n` : ""}−${money(discount)}` : "—");
    if (item.descuento_nombre) discountCell.title = item.descuento_nombre;
    row.append(
      cell("item-name", item.nombre),
      cell("item-qty", `×${item.cantidad}`),
      cell("item-price", money(item.precio)),
      discountCell,
      cell("item-subtotal", money(item.subtotal)),
    );
    list.append(row);
  }
  if (!(state.items ?? []).length) {
    const empty = document.createElement("li");
    empty.className = "cart-empty";
    empty.textContent = "Esperando el primer producto…";
    list.append(empty);
  }
  fitCartItems();
  // La letra Poppins puede terminar de cargar después y cambiar el alto de las filas: se vuelve a ajustar.
  document.fonts?.ready.then(fitCartItems);
  $("#screen-total").textContent = money(state.total);
  $("#screen-subtotal").textContent = money(state.subtotal);
  $("#screen-discount").textContent = `−${money(state.descuento)}`;
  $("#screen-net").textContent = money(state.neto);
  $("#screen-vat").textContent = money(state.iva);
  showCartPromotion();
}

function renderPaused(state) {
  const parts = [];
  const items = Number(state.n_items) || 0;
  if (items) parts.push(`${items} ${items === 1 ? "ítem" : "ítems"}`);
  if (state.hora) parts.push(`desde las ${state.hora}`);
  $("#screen-paused-detail").textContent = parts.join(" · ");
}

function renderThanks(state) {
  $("#screen-thanks-total").textContent = money(state.total);
  const payments = $("#screen-payments");
  payments.replaceChildren();
  for (const payment of state.pagos ?? []) {
    const medium = document.createElement("dt");
    medium.textContent = paymentName(payment.medio_display);
    const amount = document.createElement("dd");
    amount.textContent = money(payment.monto);
    payments.append(medium, amount);
    if (payment.monto_entregado != null) {
      const receivedLabel = document.createElement("dt");
      receivedLabel.className = "received";
      receivedLabel.textContent = "Efectivo entregado";
      const received = document.createElement("dd");
      received.className = "received";
      received.textContent = money(payment.monto_entregado);
      payments.append(receivedLabel, received);
    }
  }
  const change = $("#screen-change");
  const vuelto = Number(state.vuelto) || 0;
  change.hidden = vuelto <= 0;
  change.textContent = vuelto > 0 ? `Su vuelto es: ${money(vuelto)}` : "";
}

const PAYMENT_NAMES = { efectivo: "Efectivo", tarjeta: "Tarjeta", debito: "Débito", credito: "Crédito", prepago: "Prepago", transferencia: "Transferencia" };
const paymentName = (value) => PAYMENT_NAMES[String(value ?? "").toLowerCase()] ?? (value || "Pago");

function promotionMedia(promotion) {
  const media = document.createElement(promotion.file_type === "video" ? "video" : "img");
  media.src = promotion.url;
  if (promotion.file_type === "video") {
    media.autoplay = true;
    media.muted = true;
    media.loop = true;
    media.playsInline = true;
  } else {
    media.alt = promotion.title ?? "";
  }
  return media;
}

function showPromotion(promotion) {
  const frame = $("#promotion-frame");
  frame.replaceChildren();
  if (!promotion) {
    const logo = document.createElement("img");
    logo.className = "idle-logo";
    logo.src = "/logo.svg";
    logo.alt = "Librería Punto Aparte";
    frame.append(logo);
    return;
  }
  frame.append(promotionMedia(promotion));
  const caption = document.createElement("div");
  caption.className = "promotion-caption";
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

/** Durante la venta, como en la referencia, se muestra una promoción con imagen pequeña bajo el total. */
let cartPromotionIndex = 0;
function showCartPromotion() {
  const box = $("#screen-cart-promo");
  const images = promotions.filter((promotion) => promotion.file_type !== "video" && promotion.url);
  box.replaceChildren();
  box.hidden = images.length === 0;
  if (!images.length) return;
  cartPromotionIndex = (cartPromotionIndex + 1) % images.length;
  box.append(promotionMedia(images[cartPromotionIndex]));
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
  socket.addEventListener("close", () => {
    if (reconnectingOnPurpose) { reconnectingOnPurpose = false; connect(); return; }
    void retryOrEnd();
  });
  socket.addEventListener("error", () => socket.close());
}

// La caja (ventana que abrió esta pantalla) puede enviar un token nuevo si volvió a iniciar sesión.
window.addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.data?.type !== "pos-token" || typeof event.data.token !== "string") return;
  const sameToken = event.data.token === sessionToken();
  sessionStorage.setItem(TOKEN_KEY, event.data.token);
  // Misma sesión y conexión viva: no hay nada que hacer (antes se cerraba y mostraba «Reconectando» sin motivo).
  if (sameToken && !sessionEnded && socket?.readyState === WebSocket.OPEN) return;
  sessionEnded = false;
  $("#screen-session").hidden = true;
  void loadPromotions();
  if (socket && socket.readyState <= 1) { reconnectingOnPurpose = true; socket.close(); } else connect();
});

loadPromotions();
setInterval(loadPromotions, 120_000);
connect();
