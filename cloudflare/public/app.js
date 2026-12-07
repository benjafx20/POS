const $ = (selector) => document.querySelector(selector);
const loginView = $("#login-view");
const posView = $("#pos-view");
const staffBar = $("#staff-bar");
const cart = new Map();
const excludedProducts = new Set();
let activeTicket = null;
let activeTicketNeedsConfirmation = false;
let requestId = null;
let currentQuote = null;
let quoteVersion = 0;
let currentUser = null;
let searchTimer = null;
let adminSearchTimer = null;
let activeCatalogImportId = null;
let activeStockImportId = null;
let activeVoidSaleId = null;
let writeoffSearchTimer = null;
let writeoffRequestId = null;
let saleCustomer = null;   // cliente elegido para la venta en curso (mejora 4)
let displayUpdateQueue = Promise.resolve();
let DISPLAY_TIMEOUT_MS = 4000;   // la pantalla del cliente nunca debe retrasar la caja
let tutorialStepIndex = 0;
const completedTutorials = new Set();

function selectAppSection(section) {
  const isAdmin = currentUser?.role === "admin";
  const adminSections = new Set(["catalogo", "productos", "inventario", "descuentos", "personal", "reportes", "auditoria", "promociones", "precios", "precios-tabla", "reposicion", "etiquetas", "clientes"]);
  // Secciones para todo el personal: la merma (en Inventario, como la referencia) y el historial de ventas tienen página propia.
  const staffSections = new Set(["caja", "inicio", "mermas", "historial"]);
  const activeSection = staffSections.has(section) || (isAdmin && adminSections.has(section)) ? section : "caja";

  for (const panel of document.querySelectorAll("[data-app-panel]")) {
    panel.hidden = panel.dataset.appPanel !== activeSection;
  }
  for (const button of document.querySelectorAll("[data-app-section]")) {
    const active = button.dataset.appSection === activeSection;
    button.setAttribute("aria-pressed", String(active));
    button.classList.toggle("active", active);
  }
  $("#inventory-admin").hidden = !isAdmin || !adminSections.has(activeSection);
  syncNavigationLayout(activeSection);
  if (activeSection === "inicio") void loadHome();
  if (activeSection === "promociones") void loadPromotions();
  if (activeSection === "precios") void loadPriceAdjustments();
  if (activeSection === "precios-tabla") void loadPriceTable();
  if (activeSection === "historial") void loadHistory();
  if (activeSection === "mermas") $("#writeoff-product-query").focus();
  if (activeSection === "reposicion") void loadRestock();
  if (activeSection === "etiquetas") $("#labels-query").focus();
  if (activeSection === "clientes") void loadCustomers();
  if (activeSection === "caja") void checkCashOpening();
}

// Solo navegación visual: barra lateral (rail + subpanel) y título de la barra superior.
// El grupo de cada sección se lee del HTML ([data-nav-group-panel] que contiene su botón).
const SECTION_TITLES = {
  inicio: "Inicio",
  caja: "Punto de Venta",
  catalogo: "Catálogo",
  productos: "Productos",
  inventario: "Inventario",
  descuentos: "Descuentos",
  personal: "Personal",
  reportes: "Reportes",
  auditoria: "Auditoría",
  promociones: "Promociones de Pantalla",
  precios: "Ajuste de Precios",
  "precios-tabla": "Edición de Precios en Tabla",
  mermas: "Mermas",
  historial: "Historial de Ventas",
  reposicion: "Reposición",
  etiquetas: "Etiquetas de Precio",
  clientes: "Clientes",
};

function syncNavigationLayout(activeSection) {
  const groupPanel = document.querySelector(`[data-nav-group-panel] [data-app-section="${activeSection}"]`)?.closest("[data-nav-group-panel]");
  const group = groupPanel?.dataset.navGroupPanel || activeSection;
  document.body.dataset.navGroup = group;
  for (const panel of document.querySelectorAll("[data-nav-group-panel]")) {
    panel.hidden = panel.dataset.navGroupPanel !== group;
  }
  for (const link of document.querySelectorAll("[data-nav-group]")) {
    const active = link.dataset.navGroup === group;
    link.classList.toggle("activo", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  $("#topbar-title").textContent = SECTION_TITLES[activeSection] ?? "Punto Aparte";
}

// Pantalla Inicio: solo lee endpoints que ya existen; no calcula ni inventa cifras.
function santiagoToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Santiago", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

function setHomeCard(id, value, detail) {
  $(`#${id}`).textContent = value;
  $(`#${id}-detail`).textContent = detail;
}

async function loadHome() {
  if (!currentUser) return;
  const isAdmin = currentUser.role === "admin";
  $("#home-greeting").textContent = `Hola, ${currentUser.display_name}`;
  $("#home-subtitle").textContent = isAdmin ? "Este es el resumen del local." : "Todo listo para el turno.";
  $("#home-admin").hidden = !isAdmin;
  $("#home-cashier").hidden = isAdmin;
  showStatus("#home-status", "Actualizando resumen…");
  const failures = [];
  if (isAdmin) {
    const today = santiagoToday();
    const [sales, inventory, admins, cashiers, promotions] = await Promise.allSettled([
      api(`/api/reports/sales?desde=${today}&hasta=${today}`),
      api("/api/reports/inventory?estado=agotado"),
      api("/api/staff?role=admin&state=active"),
      api("/api/staff?role=cashier&state=active"),
      api("/api/promotions/admin"),
    ]);
    if (sales.status === "fulfilled") {
      const metrics = sales.value.metrics;
      setHomeCard("home-sales-total", money(metrics.completed_total), "Solo ventas completadas de hoy.");
      setHomeCard("home-sales-count", String(metrics.completed_count),
        metrics.voided_count ? `${metrics.voided_count} anulada(s) hoy, no incluidas.` : "Ventas completadas hoy.");
    } else {
      setHomeCard("home-sales-total", "—", sales.reason.message);
      setHomeCard("home-sales-count", "—", sales.reason.message);
      failures.push("ventas");
    }
    if (inventory.status === "fulfilled") {
      const { critical, out_of_stock: outOfStock } = inventory.value.metrics;
      const low = critical + outOfStock;
      setHomeCard("home-low-stock", String(low), low ? `${critical} bajo el mínimo · ${outOfStock} agotado(s). Revisar inventario.` : "Todo en orden.");
      $("#home-low-stock-icon").classList.toggle("rojo", low > 0);
    } else {
      setHomeCard("home-low-stock", "—", inventory.reason.message);
      failures.push("inventario");
    }
    if (admins.status === "fulfilled" && cashiers.status === "fulfilled") {
      setHomeCard("home-staff", String(admins.value.total + cashiers.value.total),
        `${admins.value.total} admin · ${cashiers.value.total} cajero(s)/a(s)`);
    } else {
      setHomeCard("home-staff", "—", (admins.reason ?? cashiers.reason).message);
      failures.push("personal");
    }
    void loadHomeCharts();
    if (promotions.status === "fulfilled") {
      const all = promotions.value.results;
      setHomeCard("home-promotions", String(all.filter((promotion) => promotion.active).length), `${all.length} cargada(s) en total.`);
    } else {
      // Sin R2 configurado el servidor responde 503 con una explicación: se muestra en la tarjeta, no como error general.
      setHomeCard("home-promotions", "—", promotions.reason.message);
    }
  } else {
    try {
      // Para cajero/a, el POS ya devuelve solo sus ventas del día (hasta 100).
      const { results } = await api("/api/sales?limit=100");
      const completed = results.filter((sale) => sale.status !== "voided");
      $("#home-cashier-count").textContent = String(completed.length);
      $("#home-cashier-total").textContent = money(completed.reduce((sum, sale) => sum + sale.total_clp, 0));
      $("#home-cashier-note").textContent = results.length >= 100
        ? "Se consideran tus últimas 100 ventas de hoy."
        : "Solo ventas completadas; las anuladas no se suman.";
    } catch (error) {
      $("#home-cashier-count").textContent = "—";
      $("#home-cashier-total").textContent = "—";
      $("#home-cashier-note").textContent = error.message;
      failures.push("ventas");
    }
  }
  showStatus("#home-status", failures.length ? `No se pudo cargar: ${failures.join(", ")}.` : "", failures.length > 0);
}

function startTopbarClock() {
  const clock = document.querySelector("[data-reloj]");
  if (!clock) return;
  const format = new Intl.DateTimeFormat("es-CL", {
    weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const paint = () => { clock.textContent = format.format(new Date()); };
  paint();
  setInterval(paint, 30000);
}

function selectReportSection(section) {
  const reportSections = new Set(["ventas", "inventario", "cierre"]);
  const activeSection = reportSections.has(section) ? section : "ventas";
  for (const panel of document.querySelectorAll("[data-report-panel]")) {
    panel.hidden = panel.dataset.reportPanel !== activeSection;
  }
  for (const button of document.querySelectorAll("[data-report-section]")) {
    const active = button.dataset.reportSection === activeSection;
    button.setAttribute("aria-pressed", String(active));
    button.classList.toggle("active", active);
  }
}

function tutorialStorageKey() {
  return "pos-tutorial-completed-v2";
}

function hasCompletedTutorial() {
  const key = tutorialStorageKey();
  if (completedTutorials.has(key)) return true;
  try {
    const completed = localStorage.getItem(key) === "true";
    if (completed) completedTutorials.add(key);
    return completed;
  } catch (error) {
    console.warn("No se pudo leer el estado de la guía rápida.", error);
    return false;
  }
}

function rememberTutorialCompletion() {
  const key = tutorialStorageKey();
  completedTutorials.add(key);
  try {
    localStorage.setItem(key, "true");
  } catch (error) {
    console.warn("No se pudo guardar el estado de la guía rápida.", error);
  }
}

function tutorialSteps(user) {
  const role = user?.role;
  const steps = [
    {
      title: "Busca o importa los productos",
      description: "En Caja, escribe al menos dos caracteres de nombre, SKU o código y pulsa Agregar en el resultado. Si vienes del cotizador, escribe su código en «Ticket del analizador», junto al buscador, y pulsa Importar.",
      points: [],
    },
    {
      title: "Revisa el carrito",
      description: "Ajusta las cantidades y comprueba los descuentos y el total antes de cobrar. El precio y el stock se vuelven a validar al confirmar la venta.",
      points: [],
    },
    {
      title: "Registra el pago",
      description: "Selecciona el medio de pago, agrega otra línea si necesitas dividirlo y escribe el monto recibido o aplicado. Pulsa Cobrar para guardar la venta y abrir el comprobante.",
      points: [],
    },
  ];
  steps.push({
    title: "Usa la pantalla del cliente",
    description: "Pulsa “Abrir pantalla cliente”; se abre otra ventana y se sincroniza sola. Déjala en el monitor frente al cliente: verá una bienvenida cuando no haya venta, el carrito y total durante la compra, y el agradecimiento al cobrar. No permite modificar ni cobrar.",
    points: [],
  });
  steps.push({
    title: role === "admin" ? "Encuentra las herramientas de administración" : "¿Qué encontrarás al entrar?",
    description: role === "cashier"
      ? "Tu cuenta está enfocada en Caja. Las opciones de administración solo aparecen para el personal autorizado."
      : role === "admin"
        ? "Usa la barra lateral izquierda para mantener el catálogo y revisar la actividad."
        : "Las opciones disponibles dependen del tipo de cuenta con que inicies sesión.",
    points: role === "cashier"
      ? [
        "Caja: busca productos, importa tickets del cotizador y registra ventas.",
        "Si necesitas un cambio de catálogo, stock o reportes, pídeselo a administración.",
      ]
      : [
        "Caja: registra ventas e importa tickets del cotizador.",
        "Inventario: productos, catálogo y cargas de stock.",
        "Reportes: ventas, inventario y cierres de caja. Auditoría tiene su propio ícono.",
      ],
  });
  return steps;
}

function renderTutorialStep() {
  const steps = tutorialSteps(currentUser);
  const step = steps[tutorialStepIndex];
  $("#tutorial-progress").textContent = `Paso ${tutorialStepIndex + 1} de ${steps.length}`;
  $("#tutorial-step-title").textContent = step.title;
  $("#tutorial-step-description").textContent = step.description;
  const points = $("#tutorial-step-points");
  points.replaceChildren();
  for (const point of step.points) points.append(node("li", "", point));
  $("#tutorial-previous").disabled = tutorialStepIndex === 0;
  $("#tutorial-next").textContent = tutorialStepIndex === steps.length - 1 ? "Terminar" : "Continuar";
}

function openTutorial() {
  tutorialStepIndex = 0;
  renderTutorialStep();
  const dialog = $("#tutorial-dialog");
  if (!dialog.open) dialog.showModal();
}

function closeTutorial() {
  rememberTutorialCompletion();
  const dialog = $("#tutorial-dialog");
  if (dialog.open) dialog.close();
}

const money = (amount) => new Intl.NumberFormat("es-CL", {
  style: "currency",
  currency: "CLP",
  maximumFractionDigits: 0,
}).format(amount);

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

async function api(path, options = {}) {
  const token = sessionStorage.getItem("pos-token");
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body && !(options.body instanceof FormData) ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  let data;
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    const error = new Error(data.detalle || "No se pudo completar la solicitud.");
    error.data = data;
    throw error;
  }
  return data;
}

function updateCustomerDisplay(state) {
  const update = displayUpdateQueue.catch(() => {}).then(() => api("/api/display/state", {
    method: "POST",
    body: JSON.stringify(state),
    signal: AbortSignal.timeout(DISPLAY_TIMEOUT_MS),
  }));
  displayUpdateQueue = update;
  void update.then(() => {
    if ($("#display-status").classList.contains("error")) showStatus("#display-status", "");
  }).catch((error) => {
    showStatus("#display-status", `La pantalla cliente no se actualizó: ${error.message}`, true);
  });
  return update;
}

function setSession(user) {
  currentUser = user;
  loginView.hidden = Boolean(user);
  posView.hidden = !user;
  staffBar.hidden = !user;
  $("#staff-name").textContent = user ? user.display_name : "";
  $("#staff-role").textContent = user ? (user.role === "admin" ? "Administrador" : "Cajero/a") : "";
  $("#staff-role").className = user?.role === "admin" ? "badge badge-admin" : "badge badge-vendedor";
  document.body.classList.toggle("layout-app", Boolean(user));
  document.body.classList.toggle("fondo-azul", !user);
  $("#app-navigation").hidden = !user;
  for (const button of document.querySelectorAll("[data-admin-only]")) {
    button.hidden = user?.role !== "admin";
  }
  // El ícono Inventario lo ve todo el personal: administración entra a Productos; cajeros/as solo tienen Mermas.
  $("#rail-inventario").hidden = !user;
  $("#rail-inventario").dataset.appSection = user?.role === "admin" ? "productos" : "mermas";
  selectAppSection("caja");
  selectReportSection("ventas");
  renderHeldSales();
  if (user) {
    void checkCashOpening();
    loadHistory();
    loadDiscountRules();
    $("#manual-discount").hidden = user.role !== "admin";
    if (user.role === "admin") {
      loadInventory();
      loadStaff();
      loadReports();
      loadAudit();
    }
    if (!hasCompletedTutorial() && !$("#tutorial-dialog").open) openTutorial();
  }
}

for (const button of document.querySelectorAll("[data-app-section]")) {
  button.addEventListener("click", () => selectAppSection(button.dataset.appSection));
}
for (const button of document.querySelectorAll("[data-report-section]")) {
  button.addEventListener("click", () => selectReportSection(button.dataset.reportSection));
}
$("#tutorial-help").addEventListener("click", openTutorial);
$("#rail-logout").addEventListener("click", () => $("#logout").click());
startTopbarClock();
$("#tutorial-help-login").addEventListener("click", openTutorial);
$("#tutorial-close").addEventListener("click", closeTutorial);
$("#tutorial-dialog").addEventListener("close", rememberTutorialCompletion);
$("#tutorial-dialog").addEventListener("cancel", rememberTutorialCompletion);
$("#tutorial-previous").addEventListener("click", () => {
  tutorialStepIndex = Math.max(0, tutorialStepIndex - 1);
  renderTutorialStep();
});
$("#tutorial-next").addEventListener("click", () => {
  const steps = tutorialSteps(currentUser);
  if (tutorialStepIndex >= steps.length - 1) {
    closeTutorial();
    return;
  }
  tutorialStepIndex += 1;
  renderTutorialStep();
});

function showStatus(selector, text, isError = false) {
  const element = $(selector);
  element.textContent = text;
  element.classList.toggle("error", isError);
}

async function searchWriteoffProducts(query) {
  if (query.trim().length < 2) {
    $("#writeoff-product").replaceChildren(new Option("Busca y selecciona un producto", ""));
    return;
  }
  try {
    const { results } = await api(`/api/products?q=${encodeURIComponent(query.trim())}`);
    const select = $("#writeoff-product");
    select.replaceChildren(new Option("Selecciona un producto", ""));
    for (const product of results) {
      const label = `${product.name} · ${product.sku || product.barcode || "Sin código"} · Stock ${product.stock}`;
      select.add(new Option(label, product.id));
    }
    if (!results.length) select.add(new Option("No se encontraron productos activos", ""));
  } catch (error) {
    showStatus("#writeoff-status", error.message, true);
  }
}

function productThumb(product, className = "product-thumb") {
  if (!product.image_key) return null;
  const image = node("img", className);
  image.src = `/media/${product.image_key}`;
  image.alt = "";
  image.loading = "lazy";
  image.addEventListener("error", () => image.remove());
  return image;
}

function formatProduct(product) {
  const row = node("li", "product-row");
  const thumb = productThumb(product);
  if (thumb) row.append(thumb);
  const description = node("div");
  description.append(node("strong", "", product.name));
  description.append(node("small", "", `${product.sku || product.barcode || "Sin código"} · Stock ${product.stock}`));
  const action = node("div", "price");
  action.append(node("strong", "", money(product.price_clp)));
  const add = node("button", "button button-secondary", "Agregar");
  add.type = "button";
  add.disabled = product.stock < 1;
  add.addEventListener("click", () => addProduct(product, 1));
  action.append(add);
  row.append(description, action);
  return row;
}

function addProduct(product, amount) {
  const current = cart.get(product.id);
  const quantity = (current?.quantity ?? 0) + amount;
  if (quantity > product.stock) {
    showStatus("#checkout-status", `Stock actual insuficiente para ${product.name}.`, true);
    return;
  }
  cart.set(product.id, { ...product, quantity });
  markTicketEdited();
  requestId = null;
  currentQuote = null;
  renderCart();
}

function markTicketEdited() {
  if (!activeTicket) return;
  activeTicketNeedsConfirmation = true;
  $("#ticket-edit-confirmed").checked = false;
}

function renderCart(refresh = true, updateDisplay = true) {
  const list = $("#cart-items");
  list.replaceChildren();
  for (const product of cart.values()) {
    const row = node("li", "cart-line");
    const description = node("div");
    description.append(node("strong", "", product.name));
    description.append(node("small", "", `${money(product.price_clp)} c/u`));
    description.append(node("small", "", `${product.sku || product.barcode || "Sin código"} · Stock actual: ${product.stock}`));
    if (product.quantity > product.stock) {
      description.append(node("small", "error", `Faltan unidades: el POS tiene ${product.stock}. Reduce la cantidad o cambia el producto.`));
    }
    const quotedLine = currentQuote?.items.find((item) => item.product_id === product.id);
    if (quotedLine?.discount_clp) {
      description.append(node("small", "", `Descuento ${money(quotedLine.discount_clp)} · ${quotedLine.discount_name || "Descuento"}`));
    }
    const omitLabel = node("label", "omit-discount");
    const omit = node("input");
    omit.type = "checkbox";
    omit.checked = excludedProducts.has(product.id);
    omit.disabled = !cart.size;
    omit.addEventListener("change", () => {
      if (omit.checked) excludedProducts.add(product.id);
      else excludedProducts.delete(product.id);
      requestId = null;
      refreshQuote();
    });
    omitLabel.append(omit, document.createTextNode(" Excluir de descuentos"));
    description.append(omitLabel);
    const controls = node("div", "quantity-controls");
    const minus = node("button", "button-quiet", "−");
    minus.type = "button";
    minus.setAttribute("aria-label", `Quitar una unidad de ${product.name}`);
    minus.addEventListener("click", () => adjustQuantity(product.id, -1));
    const quantity = node("input");
    quantity.type = "number";
    quantity.min = "1";
    quantity.max = String(product.stock);
    quantity.value = String(product.quantity);
    quantity.setAttribute("aria-label", `Cantidad de ${product.name}`);
    quantity.addEventListener("change", () => setQuantity(product.id, quantity.value));
    const plus = node("button", "button-quiet", "+");
    plus.type = "button";
    plus.disabled = product.quantity >= product.stock;
    plus.setAttribute("aria-label", `Agregar una unidad de ${product.name}`);
    plus.addEventListener("click", () => adjustQuantity(product.id, 1));
    const remove = node("button", "text-button", "Quitar");
    remove.type = "button";
    remove.addEventListener("click", () => removeProduct(product.id));
    controls.append(minus, quantity, plus, remove);
    row.append(description, controls);
    list.append(row);
  }
  $("#cart-total").textContent = currentQuote ? money(currentQuote.total_clp) : "—";
  const overStock = [...cart.values()].some((product) => product.quantity > product.stock);
  const needsConfirmation = activeTicketNeedsConfirmation && !$("#ticket-edit-confirmed").checked;
  $("#checkout").disabled = cart.size === 0 || overStock || needsConfirmation;
  $("#hold-sale").disabled = cart.size === 0;
  $("#ticket-edit-confirmation").hidden = !activeTicket || !activeTicketNeedsConfirmation;
  $("#cart-note").textContent = activeTicket
    ? `Ticket ${activeTicket}: puedes editar cantidades, quitar productos o buscar sustitutos. Se cobrará el precio vigente del POS; el ticket no reserva stock.`
    : "La cotización no reserva stock. El stock se valida de nuevo al cobrar.";
  if (refresh) refreshQuote(updateDisplay);
}

function discountRequest() {
  const generalId = $("#general-discount").value;
  const percentage = $("#discount-percent").value.trim();
  const amount = $("#discount-amount").value.trim();
  return {
    ...(generalId ? { descuento_general_id: Number(generalId) } : {}),
    ...(percentage ? { descuento_pct: percentage } : {}),
    ...(amount ? { descuento_monto: amount } : {}),
    sin_descuento_ids: [...excludedProducts],
  };
}

async function refreshQuote(updateDisplay = true) {
  const version = ++quoteVersion;
  if (!cart.size) {
    currentQuote = null;
    $("#cart-total").textContent = money(0);
    showStatus("#quote-status", "");
    if (updateDisplay && currentUser) void updateCustomerDisplay({ type: "reposo" });
    return null;
  }
  showStatus("#quote-status", "Actualizando cotización…");
  try {
    const result = await api("/api/sales/quote", {
      method: "POST",
      body: JSON.stringify({
        items: [...cart.values()].map(({ id, quantity }) => ({ product_id: id, quantity })),
        ...discountRequest(),
      }),
    });
    if (version !== quoteVersion) return null;
    currentQuote = result;
    for (const line of result.items) {
      const product = cart.get(line.product_id);
      if (product) cart.set(line.product_id, { ...product, price_clp: line.unit_price_clp, stock: line.stock });
    }
    $("#cart-total").textContent = money(result.total_clp);
    showStatus("#quote-status", `Subtotal ${money(result.subtotal_clp)} · Descuentos ${money(result.discount_clp)} · IVA incluido ${money(result.iva_clp)}.`);
    if (updateDisplay) void updateCustomerDisplay({
      type: "carrito",
      items: result.items.map((item) => ({
        nombre: cart.get(item.product_id)?.name ?? "Producto",
        cantidad: item.quantity,
        precio: item.unit_price_clp,
        descuento: item.discount_clp,
        descuento_porcentaje: (item.discount_percentage_bp / 100).toFixed(2),
        descuento_nombre: item.discount_name,
        subtotal: item.line_total_clp,
      })),
      subtotal: result.subtotal_clp,
      descuento: result.discount_clp,
      neto: result.total_clp - result.iva_clp,
      iva: result.iva_clp,
      total: result.total_clp,
    });
    renderCart(false, false);   // solo repinta: no vuelve a cotizar ni a avisar a la pantalla (evita un bucle infinito)
    for (const input of document.querySelectorAll(".payment-amount[data-auto='true']")) {
      input.value = result.total_clp > 0 ? String(result.total_clp) : "";
    }
    return result;
  } catch (error) {
    if (version !== quoteVersion) return null;
    currentQuote = null;
    $("#cart-total").textContent = "—";
    showStatus("#quote-status", error.message, true);
    return null;
  }
}

function addPaymentRow(medium = "efectivo", autoAmount = false) {
  const row = node("div", "payment-row");
  const methodLabel = node("label");
  methodLabel.append(document.createTextNode("Medio"));
  const method = node("select");
  method.className = "payment-medium";
  for (const [value, label] of [["efectivo", "Efectivo"], ["tarjeta", "Tarjeta"], ["transferencia", "Transferencia"]]) {
    const option = node("option", "", label);
    option.value = value;
    method.append(option);
  }
  method.value = medium;
  methodLabel.append(method);
  const amountLabel = node("label");
  amountLabel.append(document.createTextNode("Monto recibido/aplicado (CLP)"));
  const amount = node("input", "payment-amount");
  amount.type = "number";
  amount.min = "1";
  amount.max = "999999999";
  amount.step = "1";
  amount.required = true;
  amount.value = autoAmount && currentQuote?.total_clp ? String(currentQuote.total_clp) : "";
  amount.dataset.auto = autoAmount ? "true" : "false";
  amount.addEventListener("input", () => { amount.dataset.auto = "false"; });
  amountLabel.append(amount);
  const cardTypeLabel = node("label");
  cardTypeLabel.className = "payment-card-field";
  cardTypeLabel.append(document.createTextNode("Tipo de tarjeta"));
  const cardType = node("select");
  cardType.className = "payment-card-type";
  for (const [value, label] of [["", "—"], ["debito", "Débito"], ["credito", "Crédito"], ["prepago", "Prepago"]]) {
    const option = node("option", "", label);
    option.value = value;
    cardType.append(option);
  }
  cardTypeLabel.append(cardType);
  const authLabel = node("label");
  authLabel.className = "payment-card-field";
  authLabel.append(document.createTextNode("Autorización"));
  const auth = node("input");
  auth.className = "payment-authorization";
  auth.maxLength = 30;
  authLabel.append(auth);
  const remove = node("button", "text-button", "Quitar");
  remove.type = "button";
  remove.addEventListener("click", () => row.remove());
  const toggleCardFields = () => {
    const visible = method.value === "tarjeta";
    cardTypeLabel.hidden = !visible;
    authLabel.hidden = !visible;
  };
  method.addEventListener("change", toggleCardFields);
  toggleCardFields();
  row.append(methodLabel, amountLabel, cardTypeLabel, authLabel, remove);
  $("#payment-rows").append(row);
}

function collectPayments() {
  return [...document.querySelectorAll(".payment-row")].flatMap((row) => {
    const amount = row.querySelector(".payment-amount").value.trim();
    if (!amount) return [];
    return [{
      medio: row.querySelector(".payment-medium").value,
      monto: amount,
      tipo_tarjeta: row.querySelector(".payment-card-type").value,
      codigo_autorizacion: row.querySelector(".payment-authorization").value.trim(),
    }];
  });
}

async function loadDiscountRules() {
  try {
    const { results } = await api("/api/discount-rules");
    const select = $("#general-discount");
    const selected = select.value;
    select.replaceChildren(node("option", "", "— Ninguno —"));
    select.firstChild.value = "";
    for (const rule of results.filter((item) => item.active && item.scope === "GENERAL")) {
      const option = node("option", "", `${rule.name} · ${rule.percentage}%`);
      option.value = rule.id;
      select.append(option);
    }
    if ([...select.options].some((option) => option.value === selected)) select.value = selected;
    if (currentUser?.role === "admin") renderDiscountRules(results);
  } catch (error) {
    showStatus("#quote-status", error.message, true);
  }
}

function renderDiscountRules(rules) {
  const list = $("#discount-rules-list");
  list.replaceChildren();
  if (!rules.length) list.append(node("li", "muted", "Sin reglas de descuento."));
  for (const rule of rules) {
    const row = node("li");
    const scope = rule.scope === "GENERAL" ? "General" : rule.scope === "CATEGORY" ? `Categoría ${rule.category}` : `Marca ${rule.brand}`;
    row.append(node("span", "", `${rule.name} · ${rule.percentage}% · ${scope}${rule.active ? "" : " · INACTIVA"}`));
    const toggle = node("button", "text-button", rule.active ? "Desactivar" : "Reactivar");
    toggle.type = "button";
    toggle.addEventListener("click", async () => {
      try {
        await api(`/api/discount-rules/${encodeURIComponent(rule.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ active: !rule.active }),
        });
        await loadDiscountRules();
        await refreshQuote();
      } catch (error) {
        showStatus("#discount-rule-status", error.message, true);
      }
    });
    row.append(toggle);
    list.append(row);
  }
}

async function createDiscountRule(event) {
  event.preventDefault();
  const form = event.currentTarget; // tras un await, currentTarget ya es null
  const scope = $("#discount-rule-scope").value;
  const body = {
    name: $("#discount-rule-name").value.trim(),
    percentage: $("#discount-rule-percentage").value,
    scope,
    ...(scope === "CATEGORY" ? { category_id: $("#discount-rule-category").value } : {}),
    ...(scope === "BRAND" ? { brand_id: $("#discount-rule-brand").value } : {}),
  };
  try {
    await api("/api/discount-rules", { method: "POST", body: JSON.stringify(body) });
    form.reset();
    syncDiscountRuleScope();
    showStatus("#discount-rule-status", "Regla creada. Se aplica en nuevas cotizaciones.");
    await loadDiscountRules();
    await refreshQuote();
  } catch (error) {
    showStatus("#discount-rule-status", error.message, true);
  }
}

function syncDiscountRuleScope() {
  const scope = $("#discount-rule-scope").value;
  $("#discount-rule-category-label").hidden = scope !== "CATEGORY";
  $("#discount-rule-brand-label").hidden = scope !== "BRAND";
}

function adjustQuantity(id, amount) {
  const item = cart.get(id);
  if (!item) return;
  const quantity = item.quantity + amount;
  if (quantity <= 0) cart.delete(id);
  else if (quantity <= item.stock || quantity < item.quantity) cart.set(id, { ...item, quantity });
  else showStatus("#checkout-status", `Stock actual insuficiente para ${item.name}.`, true);
  markTicketEdited();
  requestId = null;
  currentQuote = null;
  renderCart();
}

function setQuantity(id, value) {
  const item = cart.get(id);
  if (!item) return;
  const quantity = Number(value);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > item.stock) {
    showStatus("#checkout-status", `La cantidad debe ser un entero entre 1 y el stock actual (${item.stock}).`, true);
    renderCart(false);
    return;
  }
  if (quantity === item.quantity) return;
  cart.set(id, { ...item, quantity });
  markTicketEdited();
  requestId = null;
  currentQuote = null;
  renderCart();
}

function removeProduct(id) {
  if (!cart.has(id)) return;
  cart.delete(id);
  markTicketEdited();
  requestId = null;
  currentQuote = null;
  renderCart();
}

async function searchProducts(query) {
  const list = $("#product-results");
  list.replaceChildren();
  if (query.trim().length < 2) return;
  try {
    const { results } = await api(`/api/products?q=${encodeURIComponent(query.trim())}`);
    for (const product of results) list.append(formatProduct(product));
    if (!results.length) list.append(node("li", "muted", "No se encontraron productos."));
  } catch (error) {
    list.append(node("li", "error", error.message));
  }
}

function uppercaseTicketCode(input) {
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  const uppercase = input.value.toUpperCase();
  if (input.value !== uppercase) {
    input.value = uppercase;
    input.setSelectionRange(start, end);
  }
}

async function importTicket(event) {
  event.preventDefault();
  const ticketCode = $("#ticket-code");
  const code = ticketCode.value.trim().toUpperCase();
  ticketCode.value = code;
  showStatus("#ticket-status", "Consultando ticket y catálogo POS…");
  try {
    const ticket = await api(`/api/tickets/${encodeURIComponent(code)}`);
    cart.clear();
    excludedProducts.clear();
    activeTicket = ticket.numero_ticket;
    activeTicketNeedsConfirmation = ticket.incidencias.length > 0;
    $("#ticket-edit-confirmed").checked = false;
    for (const item of ticket.items) cart.set(item.product_id, { ...item, id: item.product_id });
    requestId = null;
    currentQuote = null;
    renderCart();
    const issueText = ticket.incidencias.length
      ? ` Hay ${ticket.incidencias.length} incidencia(s): ${ticket.incidencias.map((issue) => issue.detalle).join(" ")}. Completa o quita esas líneas y confirma los cambios antes de cobrar.`
      : "";
    showStatus("#ticket-status", `Ticket cargado como carrito editable (${ticket.items.length} productos encontrados en el POS). Revisa cantidades y precios.${issueText}`, ticket.incidencias.length > 0);
  } catch (error) {
    showStatus("#ticket-status", error.message, true);
  }
}

function clearCart(updateDisplay = true) {
  cart.clear();
  excludedProducts.clear();
  activeTicket = null;
  activeTicketNeedsConfirmation = false;
  $("#ticket-edit-confirmed").checked = false;
  requestId = null;
  currentQuote = null;
  $("#general-discount").value = "";
  $("#discount-percent").value = "";
  $("#discount-amount").value = "";
  $("#payment-rows").replaceChildren();
  addPaymentRow("efectivo", true);
  selectSaleCustomer(null);
  renderCart(true, updateDisplay);
  showStatus("#ticket-status", "");
  showStatus("#checkout-status", "");
}

function addSelectOptions(selector, items) {
  const select = $(selector);
  const empty = node("option", "", "— Sin asignar —");
  empty.value = "";
  select.replaceChildren(empty);
  for (const item of items) {
    const option = node("option", "", `${item.name}${item.active ? "" : " (inactivo)"}`);
    option.value = item.id;
    option.disabled = !item.active;
    select.append(option);
  }
}

function renderLookupList(kind, items) {
  const list = $(`#${kind}-list`);
  list.replaceChildren();
  if (!items.length) list.append(node("li", "muted", "Sin elementos."));
  for (const item of items) {
    const row = node("li");
    const label = node("span", "", `${item.name}${item.active ? "" : " (inactivo)"}`);
    const actions = node("span", "admin-product-actions");
    const rename = node("button", "text-button", "Editar");
    rename.type = "button";
    rename.addEventListener("click", async () => {
      const name = window.prompt("Nuevo nombre", item.name)?.trim();
      if (!name || name === item.name) return;
      try {
        await api(`/api/${kind}/${encodeURIComponent(item.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ name }),
        });
        await loadLookups();
      } catch (error) {
        showStatus("#product-status", error.message, true);
      }
    });
    actions.append(rename);
    if (item.active) {
      const deactivate = node("button", "text-button", "Desactivar");
      deactivate.type = "button";
      deactivate.addEventListener("click", async () => {
        try {
          await api(`/api/${kind}/${encodeURIComponent(item.id)}`, { method: "DELETE" });
          await loadLookups();
          await loadInventory();
        } catch (error) {
          showStatus("#product-status", error.message, true);
        }
      });
      actions.append(deactivate);
    } else {
      const reactivate = node("button", "text-button", "Reactivar");
      reactivate.type = "button";
      reactivate.addEventListener("click", async () => {
        try {
          await api(`/api/${kind}/${encodeURIComponent(item.id)}`, {
            method: "PATCH",
            body: JSON.stringify({ active: true }),
          });
          await loadLookups();
        } catch (error) {
          showStatus("#product-status", error.message, true);
        }
      });
      actions.append(reactivate);
    }
    row.append(label, actions);
    list.append(row);
  }
}

async function loadLookups() {
  const kinds = ["categories", "brands", "suppliers"];
  const responses = await Promise.all(kinds.map((kind) => api(`/api/${kind}`)));
  kinds.forEach((kind, index) => renderLookupList(kind, responses[index].results));
  addSelectOptions("#product-category", responses[0].results);
  addSelectOptions("#product-brand", responses[1].results);
  addSelectOptions("#product-supplier", responses[2].results);
  addSelectOptions("#discount-rule-category", responses[0].results);
  addSelectOptions("#discount-rule-brand", responses[1].results);
}

function renderAdminProduct(product) {
  const row = node("li", "admin-product-row");
  const info = node("div");
  info.append(node("strong", "", product.name));
  info.append(node("small", "", `${product.sku || "Sin SKU"} · ${product.barcode || "Sin código de barras"} · ${product.category || "Sin categoría"} / ${product.brand || "Sin marca"} / ${product.supplier || "Sin proveedor"} · Costo ${product.cost_price_clp == null ? "sin verificar" : money(product.cost_price_clp)} · Venta ${money(product.sale_price_clp)} · Stock ${product.current_stock} / mínimo ${product.minimum_stock}${product.active ? "" : " · INACTIVO"}`));
  const actions = node("div", "admin-product-actions");
  const edit = node("button", "button button-quiet", "Editar");
  edit.type = "button";
  edit.addEventListener("click", () => editProduct(product.id));
  const stockHistory = node("button", "button button-quiet", "Stock");
  stockHistory.type = "button";
  stockHistory.addEventListener("click", () => showCatalogHistory(product, "stock"));
  const priceHistory = node("button", "button button-quiet", "Precios");
  priceHistory.type = "button";
  priceHistory.addEventListener("click", () => showCatalogHistory(product, "price"));
  actions.append(edit, stockHistory, priceHistory, productPhotoButton(product));
  const thumb = productThumb(product, "product-thumb product-thumb-admin");
  if (thumb) row.append(thumb);
  if (product.active) {
    const deactivate = node("button", "button button-quiet", "Desactivar");
    deactivate.type = "button";
    deactivate.addEventListener("click", async () => {
      if (!window.confirm(`¿Desactivar ${product.name}?`)) return;
      try {
        await api(`/api/products/${encodeURIComponent(product.id)}`, { method: "DELETE" });
        await loadInventory();
      } catch (error) {
        showStatus("#product-status", error.message, true);
      }
    });
    actions.append(deactivate);
  }
  row.append(info, actions);
  return row;
}

async function loadInventory(query = $("#admin-product-query").value) {
  try {
    const search = query.trim();
    const [, products] = await Promise.all([
      loadLookups(),
      search.length >= 2
        ? api(`/api/products?include_inactive=true&q=${encodeURIComponent(search)}`)
        : Promise.resolve(null),
    ]);
    const list = $("#admin-products-list");
    list.replaceChildren();
    if (search.length < 2) {
      list.append(node("li", "muted", "Escribe al menos 2 caracteres para buscar por nombre, SKU o código."));
    } else if (!products.results.length) {
      list.append(node("li", "muted", "No hay productos que coincidan con la búsqueda."));
    } else {
      for (const product of products.results) list.append(renderAdminProduct(product));
    }
  } catch (error) {
    showStatus("#product-status", error.message, true);
  }
}

function setProductForm(product = null) {
  $("#product-form-disclosure").open = Boolean(product);
  $("#product-form-summary").textContent = product ? `Editando: ${product.name}` : "Agregar producto";
  $("#product-id").value = product?.id ?? "";
  $("#product-form-title").textContent = product ? `Editar ${product.name}` : "Crear producto";
  $("#product-sku").value = product?.sku ?? "";
  $("#product-barcode").value = product?.barcode ?? "";
  $("#product-name").value = product?.name ?? "";
  $("#product-description").value = product?.description ?? "";
  $("#product-category").value = product?.category_id ?? "";
  $("#product-brand").value = product?.brand_id ?? "";
  $("#product-supplier").value = product?.supplier_id ?? "";
  $("#product-cost").value = product?.cost_price_clp ?? "";
  $("#product-price").value = product?.sale_price_clp ?? "";
  $("#product-stock").value = product?.current_stock ?? "";
  $("#product-minimum").value = product?.minimum_stock ?? "";
  $("#product-active").checked = product ? Boolean(product.active) : true;
  $("#product-reason").value = "";
  $("#cancel-product-edit").hidden = !product;
  showStatus("#product-status", "");
}

async function editProduct(id) {
  try {
    const product = await api(`/api/products/${encodeURIComponent(id)}`);
    selectAppSection("catalogo");
    setProductForm(product);
    $("#product-name").focus();
  } catch (error) {
    showStatus("#product-status", error.message, true);
  }
}

async function saveProduct(event) {
  event.preventDefault();
  const id = $("#product-id").value;
  const reason = $("#product-reason").value.trim();
  const body = {
    sku: $("#product-sku").value.trim(),
    barcode: $("#product-barcode").value.trim(),
    name: $("#product-name").value.trim(),
    description: $("#product-description").value,
    category_id: $("#product-category").value || null,
    brand_id: $("#product-brand").value || null,
    supplier_id: $("#product-supplier").value || null,
    cost_price_clp: Number($("#product-cost").value),
    sale_price_clp: Number($("#product-price").value),
    current_stock: Number($("#product-stock").value),
    minimum_stock: Number($("#product-minimum").value),
    active: $("#product-active").checked,
    reason,
  };
  if (!id) body.stock_reason = reason;
  showStatus("#product-status", "Guardando…");
  try {
    await api(id ? `/api/products/${encodeURIComponent(id)}` : "/api/products", {
      method: id ? "PATCH" : "POST",
      body: JSON.stringify(body),
    });
    setProductForm();
    showStatus("#product-status", "Producto guardado; los cambios de stock/precio quedaron registrados.");
    await loadInventory();
  } catch (error) {
    showStatus("#product-status", error.message, true);
  }
}

async function showCatalogHistory(product, type) {
  const endpoint = type === "stock" ? "stock-history" : "price-history";
  const title = type === "stock" ? `Historial de stock · ${product.name}` : `Historial de precios · ${product.name}`;
  try {
    const { results } = await api(`/api/products/${encodeURIComponent(product.id)}/${endpoint}`);
    $("#catalog-history-title").textContent = title;
    const list = $("#catalog-history-items");
    list.replaceChildren();
    if (!results.length) list.append(node("li", "muted", "Sin movimientos registrados."));
    for (const entry of results) {
      const text = type === "stock"
        ? `${entry.change_type}: ${entry.previous_stock} → ${entry.new_stock} · ${entry.reason} · ${entry.changed_by} · ${formatDate(entry.created_at)}`
        : `Costo ${entry.previous_cost_clp ?? "—"} → ${entry.new_cost_clp}; venta ${entry.previous_sale_clp ?? "—"} → ${entry.new_sale_clp} CLP · ${entry.reason} · ${entry.changed_by} · ${formatDate(entry.created_at)}`;
      list.append(node("li", "", text));
    }
    $("#catalog-history-dialog").showModal();
  } catch (error) {
    showStatus("#product-status", error.message, true);
  }
}

async function createLookup(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const kind = form.dataset.lookup;
  const data = new FormData(form);
  try {
    await api(`/api/${kind}`, { method: "POST", body: JSON.stringify({ name: data.get("name") }) });
    form.reset();
    await loadLookups();
  } catch (error) {
    showStatus("#product-status", error.message, true);
  }
}

function invalidateStockImportPreview() {
  activeStockImportId = null;
  $("#apply-stock-import").disabled = true;
  $("#stock-import-preview").replaceChildren();
}

function renderStockImportPreview(preview) {
  const quantityHeading = preview.mode === "add" ? "Unidades recibidas" : "Conteo planilla";
  const rows = preview.preview_rows.map((row) => [
    row.product_name,
    row.sku || row.barcode || "—",
    row.previous_stock,
    row.requested_quantity,
    row.new_stock,
  ]);
  $("#stock-import-preview").replaceChildren(tableElement(
    ["Producto", "SKU / código", "Stock actual", quantityHeading, "Stock resultante"],
    rows,
    "La planilla no contiene productos.",
  ));
}

async function previewStockImport() {
  const file = $("#stock-file").files[0];
  const mode = $("#stock-import-mode").value;
  if (!file) return showStatus("#stock-import-status", "Selecciona un archivo Excel .xlsx.", true);
  if (!mode) return showStatus("#stock-import-status", "Elige si la planilla reemplaza o suma stock.", true);
  if (!$("#stock-verified").checked) return showStatus("#stock-import-status", "Confirma que revisaste los códigos y cantidades.", true);
  if (!$("#stock-source").value.trim()) return showStatus("#stock-import-status", "Indica el origen de la planilla.", true);
  showStatus("#stock-import-status", "Validando Excel; todavía no se modifica el stock…");
  invalidateStockImportPreview();
  try {
    const form = new FormData();
    form.set("file", file);
    form.set("mode", mode);
    form.set("source_reference", $("#stock-source").value.trim());
    form.set("stock_verified", "true");
    const preview = await api("/api/stock/import/preview", { method: "POST", body: form });
    activeStockImportId = preview.import_id;
    renderStockImportPreview(preview);
    $("#apply-stock-import").disabled = false;
    const operation = mode === "add" ? "se sumarán unidades" : "se reemplazarán conteos";
    showStatus("#stock-import-status", `Vista previa: ${preview.rows} productos; ${preview.stock_changes} tendrán cambios de stock; ${operation}. Nada se ha aplicado. La vista previa vence en 15 minutos.`);
  } catch (error) {
    showStatus("#stock-import-status", error.message, true);
  }
}

async function applyStockImport() {
  if (!activeStockImportId) return;
  const id = activeStockImportId;
  const mode = $("#stock-import-mode").value;
  const action = mode === "add" ? "sumarán las unidades recibidas" : "reemplazará el stock actual";
  if (!window.confirm(`La planilla ${action} en el POS. Esta acción quedará en el historial. ¿Confirmas?`)) return;
  $("#apply-stock-import").disabled = true;
  try {
    const result = await api(`/api/stock/import/${encodeURIComponent(id)}/apply`, {
      method: "POST",
      body: JSON.stringify({ confirmation: `APLICAR ${id}` }),
    });
    activeStockImportId = null;
    $("#stock-file").value = "";
    $("#stock-import-mode").value = "";
    $("#stock-source").value = "";
    $("#stock-verified").checked = false;
    $("#stock-import-preview").replaceChildren();
    showStatus("#stock-import-status", `Stock actualizado para ${result.rows} productos.`);
    await loadInventory();
  } catch (error) {
    showStatus("#stock-import-status", error.message, true);
    if (error.message.includes("vista previa") || error.message.includes("stock cambió")) {
      invalidateStockImportPreview();
    }
  } finally {
    $("#apply-stock-import").disabled = !activeStockImportId;
  }
}

async function previewCatalogImport() {
  const file = $("#catalog-file").files[0];
  if (!file) return showStatus("#import-status", "Selecciona un CSV manualmente.", true);
  if (!$("#catalog-verified").checked) return showStatus("#import-status", "Confirma primero que el stock fue verificado por separado.", true);
  if (!$("#catalog-source").value.trim()) return showStatus("#import-status", "Indica la fuente o referencia del conteo verificado.", true);
  showStatus("#import-status", "Validando CSV; todavía no se modifica el catálogo…");
  $("#apply-import").disabled = true;
  activeCatalogImportId = null;
  try {
    const csv = await file.text();
    const preview = await api("/api/catalog/import/preview", {
      method: "POST",
      body: JSON.stringify({
        csv,
        source_reference: $("#catalog-source").value.trim(),
        stock_verified: true,
      }),
    });
    activeCatalogImportId = preview.import_id;
    $("#apply-import").disabled = false;
    showStatus("#import-status", `Vista previa ${preview.import_id}: ${preview.rows} filas, ${preview.creates} altas, ${preview.updates} actualizaciones, ${preview.stock_changes} cambios de stock. Nada se ha aplicado; expira en 15 minutos.`);
  } catch (error) {
    showStatus("#import-status", error.message, true);
  }
}

async function applyCatalogImport() {
  if (!activeCatalogImportId) return;
  const id = activeCatalogImportId;
  if (!window.confirm(`Se aplicarán precios, datos y stocks explícitos de ${id}. ¿Confirmas el origen verificado?`)) return;
  $("#apply-import").disabled = true;
  try {
    const result = await api(`/api/catalog/import/${encodeURIComponent(id)}/apply`, {
      method: "POST",
      body: JSON.stringify({ confirmation: `APLICAR ${id}` }),
    });
    activeCatalogImportId = null;
    showStatus("#import-status", `Importación aplicada: ${result.rows ?? "reintento idempotente"} productos.`);
    await loadInventory();
  } catch (error) {
    showStatus("#import-status", error.message, true);
    if (error.message.includes("vista previa") || error.message.includes("stock cambió")) activeCatalogImportId = null;
  } finally {
    $("#apply-import").disabled = !activeCatalogImportId;
  }
}

// ---------- Boleta / factura (registro interno; la validación final la hace el servidor) ----------
function rutVerifierDigit(body) {
  let sum = 0;
  let factor = 2;
  for (const digit of [...String(body)].reverse()) {
    sum += Number(digit) * factor;
    factor = factor === 7 ? 2 : factor + 1;
  }
  const rest = 11 - (sum % 11);
  return rest === 11 ? "0" : rest === 10 ? "K" : String(rest);
}

function normalizeRut(rut) {
  const clean = String(rut ?? "").trim().toUpperCase().replaceAll(".", "").replaceAll(" ", "");
  const index = clean.lastIndexOf("-");
  if (index < 0 && clean.length < 2) return null;
  const body = (index >= 0 ? clean.slice(0, index) : clean.slice(0, -1)).trim().replace(/^0+/, "");
  const dv = (index >= 0 ? clean.slice(index + 1) : clean.slice(-1)).trim();
  if (!/^\d{7,8}$/.test(body) || !/^[0-9K]$/.test(dv) || rutVerifierDigit(body) !== dv) return null;
  return `${body}-${dv}`;
}

function selectedDocumentType() {
  return document.querySelector('input[name="sale-document-type"]:checked')?.value === "factura" ? "factura" : "boleta";
}

function saleDocumentRequest() {
  if (selectedDocumentType() !== "factura") return { tipo_documento: "boleta" };
  return {
    tipo_documento: "factura",
    rut_receptor: $("#invoice-rut").value.trim(),
    razon_social: $("#invoice-business-name").value.trim(),
    giro: $("#invoice-activity").value.trim(),
    direccion_receptor: $("#invoice-address").value.trim(),
  };
}

function syncSaleDocument() {
  const invoice = selectedDocumentType() === "factura";
  $("#invoice-fields").hidden = !invoice;
  const rut = $("#invoice-rut").value.trim();
  const state = $("#invoice-rut-state");
  if (!invoice || !rut) {
    state.textContent = "";
    state.className = "rut-state";
    return;
  }
  const valid = normalizeRut(rut);
  state.textContent = valid ? `✓ ${valid}` : "RUT inválido";
  state.className = valid ? "rut-state ok" : "rut-state error";
}

function resetSaleDocument() {
  const boleta = document.querySelector('input[name="sale-document-type"][value="boleta"]');
  if (boleta) boleta.checked = true;
  for (const id of ["#invoice-rut", "#invoice-business-name", "#invoice-activity", "#invoice-address"]) $(id).value = "";
  syncSaleDocument();
}

for (const radio of document.querySelectorAll('input[name="sale-document-type"]')) radio.addEventListener("change", syncSaleDocument);
$("#invoice-rut").addEventListener("input", syncSaleDocument);

async function checkout() {
  const button = $("#checkout");
  button.disabled = true;
  showStatus("#checkout-status", "Validando precios y stock actual…");
  requestId ||= crypto.randomUUID();
  try {
    // Si otra cotización reemplaza a esta (p. ej. al cambiar una cantidad justo antes de cobrar), refreshQuote
    // devuelve null: se reintenta una vez en vez de abandonar el cobro en silencio.
    let quote = await refreshQuote();
    if (!quote && cart.size) quote = await refreshQuote();
    if (!quote) {
      showStatus("#checkout-status", cart.size
        ? `No se pudo cobrar: ${$("#quote-status").classList.contains("error") && $("#quote-status").textContent
          ? $("#quote-status").textContent
          : "no se pudo validar la cotización. Intenta de nuevo."}`
        : "Agrega productos al carrito antes de cobrar.", true);
      return;
    }
    const sale = await api("/api/sales", {
      method: "POST",
      body: JSON.stringify({
        request_id: requestId,
        ticket_code: activeTicket,
        ticket_adjusted: activeTicketNeedsConfirmation && $("#ticket-edit-confirmed").checked,
        items: [...cart.values()].map(({ id, quantity }) => ({ product_id: id, quantity })),
        ...discountRequest(),
        pagos: collectPayments(),
        documento: saleDocumentRequest(),
        cliente_id: saleCustomer?.id ?? null,
      }),
    });
    clearCart(false);
    resetSaleDocument();
    void updateCustomerDisplay({   // sin await: un fallo o una demora de la pantalla no puede retrasar el comprobante
      type: "gracias",
      total: sale.total_clp,
      vuelto: sale.change_clp,
      pagos: (sale.payments ?? []).map((payment) => ({
        medio_display: payment.medium,
        monto: payment.amount_clp,
        monto_entregado: payment.amount_received_clp,
      })),
    }).catch(() => {});
    showStatus("#checkout-status", sale.notification_state === "pending"
      ? "Venta registrada. El aviso al analizador está pendiente; puedes reintentar desde el comprobante."
      : "Venta registrada correctamente.");
    await loadHistory();
    await openReceipt(sale.id);
  } catch (error) {
    showStatus("#checkout-status", error.data?.incidencias
      ? `${error.message} ${error.data.incidencias.map((issue) => issue.detalle).join(" ")}`
      : error.message, true);
  } finally {
    const overStock = [...cart.values()].some((product) => product.quantity > product.stock);
    const needsConfirmation = activeTicketNeedsConfirmation && !$("#ticket-edit-confirmed").checked;
    button.disabled = cart.size === 0 || overStock || needsConfirmation;
  }
}

function renderStaffMember(member) {
  const row = node("li");
  const info = node("span", "", `${member.display_name} · ${member.username} · ${member.role === "admin" ? "Administración" : "Cajero/a"} · ${member.active ? "Activo" : "Inactivo"}`);
  const actions = node("span", "admin-product-actions");
  const edit = node("button", "text-button", "Editar");
  edit.type = "button";
  edit.addEventListener("click", async () => {
    const displayName = window.prompt("Nombre visible", member.display_name)?.trim();
    if (!displayName) return;
    const role = window.prompt("Rol: admin o cashier", member.role)?.trim();
    if (!role) return;
    try {
      await api(`/api/staff/${encodeURIComponent(member.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ display_name: displayName, role }),
      });
      await loadStaff();
    } catch (error) {
      showStatus("#staff-status", error.message, true);
    }
  });
  const toggle = node("button", "text-button", member.active ? "Desactivar" : "Reactivar");
  toggle.type = "button";
  toggle.addEventListener("click", async () => {
    try {
      await api(`/api/staff/${encodeURIComponent(member.id)}/toggle-active`, { method: "POST" });
      await loadStaff();
    } catch (error) {
      showStatus("#staff-status", error.message, true);
    }
  });
  const reset = node("button", "text-button", "Restablecer contraseña");
  reset.type = "button";
  reset.addEventListener("click", async () => {
    const password = window.prompt(`Nueva contraseña para ${member.username}`);
    if (password === null) return;
    const confirmPassword = window.prompt("Repite la nueva contraseña");
    if (confirmPassword === null) return;
    try {
      await api(`/api/staff/${encodeURIComponent(member.id)}/reset-password`, {
        method: "POST",
        body: JSON.stringify({ password, confirm_password: confirmPassword }),
      });
      showStatus("#staff-status", `Contraseña restablecida para ${member.username}; se cerraron sus sesiones.`);
      await loadStaff();
    } catch (error) {
      showStatus("#staff-status", error.message, true);
    }
  });
  const remove = node("button", "text-button", "Eliminar");
  remove.type = "button";
  remove.addEventListener("click", async () => {
    if (!window.confirm(`¿Eliminar la cuenta ${member.username}? Las cuentas con ventas o historial no se pueden eliminar.`)) return;
    try {
      await api(`/api/staff/${encodeURIComponent(member.id)}`, { method: "DELETE" });
      await loadStaff();
    } catch (error) {
      showStatus("#staff-status", error.message, true);
    }
  });
  actions.append(edit, toggle, reset, remove);
  row.append(info, actions);
  return row;
}

async function loadStaff() {
  try {
    const { results } = await api("/api/staff");
    const list = $("#staff-list");
    list.replaceChildren();
    if (!results.length) list.append(node("li", "muted", "Sin cuentas de personal."));
    for (const member of results) list.append(renderStaffMember(member));
  } catch (error) {
    showStatus("#staff-status", error.message, true);
  }
}

$("#staff-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget; // tras un await, currentTarget ya es null
  const body = {
    username: $("#staff-username").value.trim(),
    display_name: $("#staff-display-name").value.trim(),
    role: $("#staff-role").value,
    password: $("#staff-password").value,
    confirm_password: $("#staff-confirm-password").value,
  };
  try {
    await api("/api/staff", { method: "POST", body: JSON.stringify(body) });
    form.reset();
    showStatus("#staff-status", "Cuenta creada.");
    await loadStaff();
  } catch (error) {
    showStatus("#staff-status", error.message, true);
  }
});

$("#own-password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget; // tras un await, currentTarget ya es null
  try {
    await api("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({
        current_password: $("#own-current-password").value,
        password: $("#own-new-password").value,
        confirm_password: $("#own-confirm-password").value,
      }),
    });
    form.reset();
    showStatus("#staff-status", "Tu contraseña se actualizó.");
  } catch (error) {
    showStatus("#staff-status", error.message, true);
  }
});

let activeSalesReport = null;
let salesReportPage = 1;
let auditPage = 1;

function salesReportQuery(page = salesReportPage) {
  const query = new URLSearchParams();
  if ($("#report-from").value) query.set("desde", $("#report-from").value);
  if ($("#report-to").value) query.set("hasta", $("#report-to").value);
  if ($("#report-cashier").value) query.set("vendedor", $("#report-cashier").value);
  query.set("page", String(page));
  return query;
}

function inventoryReportQuery() {
  const query = new URLSearchParams();
  if ($("#report-category").value) query.set("categoria", $("#report-category").value);
  query.set("estado", $("#report-stock-state").value);
  return query;
}

function tableElement(headers, rows, emptyMessage = "Sin registros.") {
  const wrapper = node("div", "report-table-scroll");
  const table = node("table", "report-table");
  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  for (const header of headers) headerRow.append(node("th", "", header));
  thead.append(headerRow);
  const tbody = document.createElement("tbody");
  if (!rows.length) {
    const row = document.createElement("tr");
    const cell = node("td", "muted", emptyMessage);
    cell.colSpan = headers.length;
    row.append(cell);
    tbody.append(row);
  } else {
    for (const values of rows) {
      const row = document.createElement("tr");
      for (const value of values) row.append(node("td", "", String(value ?? "—")));
      tbody.append(row);
    }
  }
  table.append(thead, tbody);
  wrapper.append(table);
  return wrapper;
}

function reportSection(container, title, headers, rows, emptyMessage) {
  const section = node("section", "report-subsection");
  section.append(node("h4", "", title));
  section.append(tableElement(headers, rows, emptyMessage));
  container.append(section);
}

function reportDisclosureSection(container, title, headers, rows, emptyMessage) {
  const section = node("details", "report-subsection report-disclosure");
  section.append(node("summary", "", `${title} · ${rows.length}`));
  section.append(tableElement(headers, rows, emptyMessage));
  container.append(section);
}

function reportMetricCards(metrics, definitions) {
  const grid = node("div", "report-metrics");
  for (const [label, value, note = ""] of definitions) {
    const card = node("div", "report-metric");
    card.append(node("span", "muted", label), node("strong", "", value));
    if (note) card.append(node("small", "muted", note));
    grid.append(card);
  }
  return grid;
}

function reportDateTime(value) {
  return new Intl.DateTimeFormat("es-CL", {
    timeZone: "America/Santiago",
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

function reportDayLabel(value) {
  const [year, month, day] = value.split("-");
  return `${day}/${month}/${year}`;
}

function renderSalesReport(report) {
  activeSalesReport = report;
  $("#report-from").value = report.desde;
  $("#report-to").value = report.hasta;
  const cashier = $("#report-cashier");
  const selectedCashier = report.vendedor_id;
  cashier.replaceChildren(node("option", "", "Todos los vendedores"));
  cashier.options[0].value = "";
  for (const user of report.cashiers) {
    const option = node("option", "", user.name);
    option.value = user.id;
    cashier.append(option);
  }
  cashier.value = selectedCashier;
  if (!$("#cash-close-day").value) $("#cash-close-day").value = report.hasta;

  const content = $("#sales-report-content");
  content.replaceChildren();
  const metrics = report.metrics;
  const hasSales = metrics.completed_count > 0 || metrics.voided_count > 0;
  $(".report-exports").hidden = !hasSales;
  if (!hasSales) {
    const emptyState = node("div", "empty-state");
    emptyState.append(
      node("strong", "", "No hay ventas en este período"),
      node("p", "muted", "Prueba otro rango de fechas o registra una venta. Aquí aparecerán el resumen y los detalles."),
    );
    content.append(emptyState);
    return;
  }
  content.append(reportMetricCards(metrics, [
    ["Ventas completadas", String(metrics.completed_count), `${metrics.units_sold} unidades vendidas`],
    ["Total vendido", money(metrics.completed_total), `Subtotal ${money(metrics.completed_subtotal)} · IVA registrado ${money(metrics.iva_total_recorded)}`],
    ["Ticket promedio", money(metrics.average_ticket), "Solo ventas completadas"],
    ["Ventas anuladas", String(metrics.voided_count), `${money(metrics.voided_total)} anulados`],
    ["Devoluciones", money(metrics.returns_total ?? 0), `${metrics.returns_count ?? 0} devolución(es) · neto ${money(metrics.net_after_returns ?? metrics.completed_total)}`],
  ]));
  if (metrics.sales_missing_iva) {
    content.append(node("p", "report-warning", `${metrics.sales_missing_iva} venta(s) completada(s) no tienen IVA histórico registrado; el total mostrado suma solo valores disponibles.`));
  }
  const dayRows = report.per_day.map((day) => {
    const row = document.createElement("div");
    row.className = "report-bar-row";
    row.append(node("span", "", reportDayLabel(day.date)));
    const track = node("span", "report-bar-track");
    const fill = node("span", "report-bar-fill");
    fill.style.width = `${day.percentage}%`;
    track.append(fill);
    row.append(track, node("span", "", `${money(day.total)} · ${day.count} venta(s)`));
    return row;
  });
  const daily = node("section", "report-subsection");
  daily.append(node("h4", "", "Ventas por día"));
  const bars = node("div", "report-bars");
  for (const row of dayRows) bars.append(row);
  daily.append(bars);
  content.append(daily);
  reportDisclosureSection(content, "Ventas por vendedor", ["Vendedor", "Ventas", "Total"],
    report.per_cashier.map((row) => [row.name, row.count, money(row.total)]),
    "Sin ventas por vendedor en el período.");
  reportDisclosureSection(content, "Medios de pago", ["Medio", "Pagos", "Total"],
    report.per_payment.map((row) => [row.name, row.count, money(row.total)]),
    "Sin pagos registrados en el período.");
  reportDisclosureSection(content, "Top productos", ["SKU", "Producto", "Cantidad", "Subtotal"],
    report.top_products.map((row) => [row.sku, row.name, row.quantity, money(row.subtotal)]),
    "Sin productos vendidos en el período.");
  reportDisclosureSection(content, "Productos con stock bajo",
    ["SKU", "Producto", "Categoría", "Stock actual", "Stock mínimo", "Faltante"],
    report.low_stock.map((row) => [row.sku, row.name, row.category, row.current_stock, row.minimum_stock, row.shortage]),
    "No hay productos bajo el stock mínimo.");

  const salesSection = node("details", "report-subsection report-disclosure");
  salesSection.append(node("summary", "", `Detalle de ventas · ${report.sales_count} registro(s)`));
  const salesTable = tableElement(
    ["N°", "Fecha", "Vendedor", "Estado", "Pago", "Total"],
    report.sales.map((sale) => [
      `#${sale.id}`,
      reportDateTime(sale.created_at),
      sale.cashier,
      sale.state_label,
      sale.payment_names.join(", ") || "—",
      money(sale.total_clp),
    ]),
    "Sin ventas en el período.",
  );
  salesSection.append(salesTable);
  const rows = salesTable.querySelectorAll("tbody tr");
  report.sales.forEach((sale, index) => {
    const firstCell = rows[index]?.querySelector("td");
    if (!firstCell) return;
    const open = node("button", "report-link", `#${sale.id}`);
    open.type = "button";
    open.addEventListener("click", () => openReceipt(sale.id));
    firstCell.replaceChildren(open);
  });
  const pagination = node("div", "report-pagination");
  pagination.append(
    node("span", "muted", `Página ${report.page} de ${report.pages}`),
  );
  const previous = node("button", "button button-quiet", "Anterior");
  previous.type = "button";
  previous.disabled = report.page <= 1;
  previous.addEventListener("click", () => loadSalesReport(report.page - 1));
  const next = node("button", "button button-quiet", "Siguiente");
  next.type = "button";
  next.disabled = report.page >= report.pages;
  next.addEventListener("click", () => loadSalesReport(report.page + 1));
  pagination.append(previous, next);
  salesSection.append(pagination);
  content.append(salesSection);
}

function renderInventoryReport(report) {
  const category = $("#report-category");
  const selected = report.category_id;
  category.replaceChildren(node("option", "", "Todas las categorías"));
  category.options[0].value = "";
  for (const item of report.categories) {
    const option = node("option", "", item.name);
    option.value = item.id;
    category.append(option);
  }
  category.value = selected;
  $("#report-stock-state").value = report.state;
  const content = $("#inventory-report-content");
  content.replaceChildren();
  const m = report.metrics;
  if (m.active_skus === 0) {
    const emptyState = node("div", "empty-state");
    emptyState.append(
      node("strong", "", "No hay productos activos en el inventario"),
      node("p", "muted", "Agrega productos al catálogo para consultar existencias y valorización."),
    );
    content.append(emptyState);
    return;
  }
  content.append(reportMetricCards(m, [
    ["SKUs activos", String(m.active_skus), `${m.units} unidades en stock`],
    ["Valorización a costo", money(m.known_cost_value), "Solo productos con costo verificado"],
    ["Valorización a venta", money(m.sale_value), "Stock × precio de venta"],
    ["Crítico / agotado", `${m.critical} / ${m.out_of_stock}`, "Crítico (≤ mínimo) / agotado"],
  ]));
  if (m.missing_cost_products) {
    content.append(node("p", "report-warning",
      `${m.missing_cost_products} producto(s), ${m.missing_cost_units} unidad(es), no tienen costo verificado. La valorización a costo es parcial; no se imputó un valor.`));
  }
  reportSection(content, `Productos · ${report.filtered_count} fila(s)`,
    ["SKU", "Producto", "Categoría", "Marca", "Stock", "Mínimo", "Costo", "Venta", "Valor costo", "Valor venta"],
    report.products.map((product) => [
      product.sku,
      product.name,
      product.category,
      product.brand,
      product.current_stock,
      product.minimum_stock,
      product.cost_price_clp == null ? "Sin verificar" : money(product.cost_price_clp),
      money(product.sale_price_clp),
      product.cost_value == null ? "Sin verificar" : money(product.cost_value),
      money(product.sale_value),
    ]),
    "No hay productos para los filtros seleccionados.");
}

async function loadSalesReport(page = 1) {
  salesReportPage = page;
  showStatus("#sales-report-status", "Calculando reporte…");
  try {
    const report = await api(`/api/reports/sales?${salesReportQuery(page)}`);
    renderSalesReport(report);
    const salesMessage = report.metrics.completed_count || report.metrics.voided_count
      ? `Período ${report.desde} a ${report.hasta}. Los totales incluyen ventas completadas; las anuladas se listan por separado.`
      : `Período ${report.desde} a ${report.hasta}. Sin ventas registradas.`;
    showStatus("#sales-report-status", salesMessage);
  } catch (error) {
    showStatus("#sales-report-status", error.message, true);
  }
}

async function loadInventoryReport() {
  showStatus("#inventory-report-status", "Calculando inventario…");
  try {
    const report = await api(`/api/reports/inventory?${inventoryReportQuery()}`);
    renderInventoryReport(report);
    showStatus("#inventory-report-status", "Los indicadores valorizan todo el inventario activo; el filtro aplica a la tabla.");
  } catch (error) {
    showStatus("#inventory-report-status", error.message, true);
  }
}

async function loadReports() {
  await Promise.all([loadSalesReport(), loadInventoryReport()]);
}

async function loadAudit(page = auditPage) {
  const query = new URLSearchParams({ page: String(page) });
  if ($("#audit-type").value) query.set("tipo", $("#audit-type").value);
  if ($("#audit-user").value.trim()) query.set("usuario", $("#audit-user").value.trim());
  if ($("#audit-from").value) query.set("fecha_desde", $("#audit-from").value);
  if ($("#audit-to").value) query.set("fecha_hasta", $("#audit-to").value);
  showStatus("#audit-status", "Cargando auditoría…");
  try {
    const audit = await api(`/api/audit?${query}`);
    auditPage = audit.page;
    const typeSelect = $("#audit-type");
    const selectedType = typeSelect.value;
    typeSelect.replaceChildren(new Option("Todos", ""));
    for (const type of audit.types) typeSelect.add(new Option(type, type));
    typeSelect.value = selectedType;

    const content = $("#audit-content");
    content.replaceChildren();
    const rows = audit.results.map((event) => [
      reportDateTime(event.created_at),
      event.actor_username,
      `${event.actor_role} · ${event.event_type}`,
      event.target_id ?? "—",
      JSON.stringify(event.details),
      event.client_ip ?? "—",
    ]);
    content.append(tableElement(["Fecha", "Usuario", "Evento", "Objetivo", "Detalle", "IP"], rows, "Sin eventos para estos filtros."));

    const footer = node("div", "report-pagination");
    footer.append(node("span", "muted", `${audit.total} eventos · página ${audit.page} de ${audit.pages}`));
    const previous = node("button", "button button-quiet", "Anterior");
    previous.type = "button";
    previous.disabled = audit.page <= 1;
    previous.addEventListener("click", () => loadAudit(audit.page - 1));
    const next = node("button", "button button-quiet", "Siguiente");
    next.type = "button";
    next.disabled = audit.page >= audit.pages;
    next.addEventListener("click", () => loadAudit(audit.page + 1));
    footer.append(previous, next);
    content.append(footer);
    showStatus("#audit-status", "");
  } catch (error) {
    showStatus("#audit-status", error.message, true);
  }
}

function reportAuthHeaders() {
  const token = sessionStorage.getItem("pos-token");
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function downloadReportCsv(path, statusSelector) {
  try {
    const response = await fetch(path, { headers: reportAuthHeaders() });
    if (!response.ok) {
      let data = {};
      try { data = await response.json(); } catch { /* use fallback below */ }
      throw new Error(data.detalle || "No se pudo exportar el informe.");
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = node("a");
    anchor.href = url;
    anchor.download = response.headers.get("content-disposition")?.match(/filename="([^"]+)"/)?.[1] || "reporte.csv";
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    showStatus(statusSelector, "Archivo descargado.");
  } catch (error) {
    showStatus(statusSelector, error.message, true);
  }
}

async function printSalesReport() {
  const printWindow = window.open("about:blank", "_blank");
  if (!printWindow) return showStatus("#sales-report-status", "Permite las ventanas emergentes para imprimir el informe.", true);
  try {
    const response = await fetch(`/api/reports/sales/print?${salesReportQuery(1)}`, {
      headers: reportAuthHeaders(),
    });
    if (!response.ok) {
      let data = {};
      try { data = await response.json(); } catch { /* use fallback below */ }
      throw new Error(data.detalle || "No se pudo preparar la impresión.");
    }
    printWindow.document.open();
    printWindow.document.write(await response.text());
    printWindow.document.close();
    showStatus("#sales-report-status", "Usa Imprimir → Guardar como PDF en el navegador.");
  } catch (error) {
    printWindow.close();
    showStatus("#sales-report-status", error.message, true);
  }
}

function renderCashClose(closure) {
  const content = $("#cash-close-content");
  content.replaceChildren();
  // (la sección de caja va primero: apertura, devoluciones y arqueo)
  if (closure.caja) renderCashSection(content, closure.caja);
  if (closure.cantidad_ventas === 0 && closure.cantidad_anuladas === 0) {
    const emptyState = node("div", "empty-state");
    emptyState.append(
      node("strong", "", "Sin movimientos en esta fecha"),
      node("p", "muted", "No se registraron ventas ni anulaciones. Puedes registrar el cierre para dejar constancia del día."),
    );
    content.append(emptyState);
    return;
  }
  content.append(reportMetricCards(closure, [
    ["Ventas completadas", String(closure.cantidad_ventas), `${closure.unidades_vendidas} unidades`],
    ["Total vendido", money(closure.total_vendido), `Ticket promedio ${money(closure.ticket_promedio)}`],
    ["Ventas anuladas", String(closure.cantidad_anuladas), `${money(closure.total_anulado)} anulados`],
    ["Medios de pago", String(closure.por_medio.length), "Formas registradas"],
  ]));
  if (closure.ventas_sin_iva_registrado) {
    content.append(node("p", "report-warning", `${closure.ventas_sin_iva_registrado} venta(s) completada(s) no tienen IVA histórico registrado.`));
  }
  reportSection(content, "Totales por medio de pago", ["Medio", "Pagos", "Total"],
    closure.por_medio.map((row) => [row.nombre, row.cantidad, money(row.total)]),
    "Sin pagos registrados.");
  reportSection(content, "Totales por vendedor", ["Vendedor", "Ventas", "Total"],
    closure.por_vendedor.map((row) => [row.nombre, row.cantidad, money(row.total)]),
    "Sin ventas registradas.");
}

$("#sales-report-filter").addEventListener("submit", (event) => {
  event.preventDefault();
  loadSalesReport(1);
});
$("#inventory-report-filter").addEventListener("submit", (event) => {
  event.preventDefault();
  loadInventoryReport();
});
$("#audit-filter").addEventListener("submit", (event) => {
  event.preventDefault();
  loadAudit(1);
});
$("#sales-report-print").addEventListener("click", printSalesReport);
$("#inventory-report-print").addEventListener("click", () => {
  document.body.dataset.printReport = "inventory";
  window.addEventListener("afterprint", () => delete document.body.dataset.printReport, { once: true });
  window.print();
  setTimeout(() => delete document.body.dataset.printReport, 60_000);
});
$("#inventory-report-csv").addEventListener("click", () => {
  downloadReportCsv(`/api/reports/inventory/export.csv?${inventoryReportQuery()}`, "#inventory-report-status");
});
document.querySelectorAll("[data-report-export]").forEach((button) => {
  button.addEventListener("click", () => {
    const query = salesReportQuery(1);
    query.set("conjunto", button.dataset.reportExport);
    downloadReportCsv(`/api/reports/sales/export.csv?${query}`, "#sales-report-status");
  });
});
document.querySelectorAll("[data-report-file]").forEach((button) => {
  button.addEventListener("click", () => {
    const format = button.dataset.format === "pdf" ? "pdf" : "xlsx";
    if (button.dataset.reportFile === "inventory") {
      downloadReportCsv(`/api/reports/inventory/export.${format}?${inventoryReportQuery()}`, "#inventory-report-status");
    } else {
      downloadReportCsv(`/api/reports/sales/export.${format}?${salesReportQuery(1)}`, "#sales-report-status");
    }
  });
});
$("#cash-close-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  showStatus("#cash-close-status", "Calculando y registrando cierre…");
  try {
    const closure = await api("/api/reports/close", {
      method: "POST",
      body: JSON.stringify({
        dia: $("#cash-close-day").value,
        ...($("#cash-close-counted").value.trim() ? { efectivo_contado: Number($("#cash-close-counted").value) } : {}),
      }),
    });
    renderCashClose(closure);
    showStatus("#cash-close-status", closure.auditoria_registrada
      ? `Cierre del ${closure.dia} registrado en auditoría.`
      : `Cierre del ${closure.dia} calculado, pero no se pudo registrar la auditoría.`, !closure.auditoria_registrada);
  } catch (error) {
    showStatus("#cash-close-status", error.message, true);
  }
});

function formatDate(value) {
  return new Intl.DateTimeFormat("es-CL", { dateStyle: "short", timeStyle: "short" }).format(new Date(value));
}

let recentSales = [];

function renderSaleHistory() {
  const list = $("#sales-history");
  list.replaceChildren();
  if (!recentSales.length) {
    list.append(node("li", "muted", "Todavía no hay ventas."));
    return;
  }
  const sort = $("#sales-history-sort").value;
  const results = [...recentSales].sort((a, b) => {
    if (sort === "amount-high") return b.total_clp - a.total_clp;
    if (sort === "amount-low") return a.total_clp - b.total_clp;
    if (sort === "cashier") return (a.cashier ?? "").localeCompare(b.cashier ?? "", "es", { sensitivity: "base" });
    const dateOrder = Date.parse(a.created_at) - Date.parse(b.created_at);
    return sort === "oldest" ? dateOrder : -dateOrder;
  });
  for (const sale of results) {
    const row = node("li", "history-row");
    const open = node("button", "", `${money(sale.total_clp)} · ${sale.ticket_code ? `Ticket ${sale.ticket_code}` : "Venta directa"}`);
    open.type = "button";
    open.append(node("small", "", `${formatDate(sale.created_at)} · ${sale.cashier}${sale.status === "voided" ? " · ANULADA" : ""}`));
    open.addEventListener("click", () => openReceipt(sale.id));
    row.append(open);
    if (sale.notification_state === "pending") {
      const notify = node("button", "text-button", "Reintentar aviso");
      notify.type = "button";
      notify.addEventListener("click", async () => {
        try {
          await api(`/api/sales/${encodeURIComponent(sale.id)}/notify`, { method: "POST" });
          await loadHistory();
        } catch (error) {
          showStatus("#checkout-status", error.message, true);
        }
      });
      row.append(notify);
    }
    if (sale.status === "completed") {
      const returnButton = node("button", "text-button", "Devolver");
      returnButton.type = "button";
      returnButton.addEventListener("click", () => openReturnDialog(sale.id));
      row.append(returnButton);
      const voidButton = node("button", "text-button", "Anular");
      voidButton.type = "button";
      voidButton.addEventListener("click", () => {
        activeVoidSaleId = sale.id;
        $("#void-category").value = "Error de cobro";
        $("#void-detail").value = "";
        $("#void-admin-username").value = "";
        $("#void-admin-password").value = "";
        $("#void-authorization").hidden = currentUser?.role === "admin";
        showStatus("#void-status", "");
        $("#void-dialog").showModal();
      });
      row.append(voidButton);
    }
    list.append(row);
  }
}

async function loadHistory() {
  try {
    const { results } = await api("/api/sales?limit=30");
    recentSales = results;
    renderSaleHistory();
  } catch {
    $("#sales-history").replaceChildren(node("li", "error", "No se pudo cargar el historial."));
  }
}

async function openReceipt(id) {
  try {
    const sale = await api(`/api/sales/${encodeURIComponent(id)}`);
    const content = $("#receipt-content");
    content.replaceChildren();
    const metadata = node("p", "receipt-meta");
    metadata.append(node("strong", "receipt-document", sale.document_type === "factura" ? "FACTURA (registro interno)" : "BOLETA (registro interno)"));
    metadata.append(document.createElement("br"));
    if (sale.document_type === "factura") {
      for (const line of [`RUT: ${sale.receiver_rut}`, `Razón social: ${sale.receiver_business_name}`, `Giro: ${sale.receiver_activity}`, `Dirección: ${sale.receiver_address}`]) {
        metadata.append(document.createTextNode(line));
        metadata.append(document.createElement("br"));
      }
    }
    if (sale.customer_name) {
      metadata.append(document.createTextNode(`Cliente: ${sale.customer_name}${sale.customer_rut ? ` (${sale.customer_rut})` : ""}`));
      metadata.append(document.createElement("br"));
    }
    metadata.append(document.createTextNode(`Venta ${sale.id} · ${formatDate(sale.created_at)} · ${sale.cashier}`));
    metadata.append(document.createElement("br"));
    metadata.append(document.createTextNode(sale.ticket_code ? `Ticket analizador: ${sale.ticket_code}` : "Venta directa"));
    metadata.append(document.createElement("br"));
    metadata.append(document.createTextNode(`Estado del aviso: ${sale.notification_state}`));
    metadata.append(document.createElement("br"));
    metadata.append(document.createTextNode(`Estado de venta: ${sale.status === "voided" ? "ANULADA" : "Completada"}`));
    if (sale.status === "voided") {
      metadata.append(document.createElement("br"));
      metadata.append(document.createTextNode(`Anulada ${sale.voided_at ? formatDate(sale.voided_at) : ""} por ${sale.voided_by_name || "personal"}${sale.void_authorized_by_name ? ` · autorizada por ${sale.void_authorized_by_name}` : ""}. Motivo: ${sale.void_reason}`));
    }
    content.append(metadata);
    const lines = node("div", "receipt-items");
    for (const item of sale.items) {
      const line = node("div", "receipt-item");
      const description = node("span");
      description.append(node("span", "", `${item.quantity} × ${item.product_name} (${money(item.unit_price_clp)})`));
      if (item.discount_clp) description.append(node("small", "", `Descuento ${money(item.discount_clp)} · ${item.discount_name || "Descuento"}`));
      else if (item.discount_omitted) description.append(node("small", "", "Descuentos omitidos"));
      line.append(description, node("strong", "", money(item.line_total_clp)));
      lines.append(line);
    }
    content.append(lines);
    const total = node("p", "total-row");
    const vatSummary = sale.iva_clp == null ? "IVA no registrado" : `IVA incluido ${money(sale.iva_clp)}`;
    total.append(node("span", "", `Subtotal ${money(sale.subtotal_clp)} · Descuento ${money(sale.discount_clp)} · ${vatSummary}`));
    total.append(node("strong", "", `Total ${money(sale.total_clp)}`));
    content.append(total);
    if (sale.payments.length) {
      const payments = node("ul", "receipt-payments");
      for (const payment of sale.payments) {
        const detail = payment.medium === "tarjeta" && payment.card_type ? ` · ${payment.card_type}` : "";
        const received = payment.amount_received_clp != null && payment.amount_received_clp !== payment.amount_clp
          ? ` · Recibido ${money(payment.amount_received_clp)}`
          : "";
        payments.append(node("li", "", `${payment.medium}${detail}: ${money(payment.amount_clp)}${received}${payment.authorization_code ? ` · Aut. ${payment.authorization_code}` : ""}`));
      }
      content.append(payments);
    }
    const change = node("p", "receipt-meta", `Vuelto: ${money(sale.change_clp)}`);
    content.append(change);
    if (Number(sale.returned_clp) > 0) {
      content.append(node("p", "receipt-meta receipt-returned", `Devoluciones registradas: ${money(sale.returned_clp)} · Neto ${money(sale.total_clp - sale.returned_clp)}`));
    }
    $("#receipt-dialog").showModal();
  } catch (error) {
    showStatus("#checkout-status", error.message, true);
  }
}

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const formElement = event.currentTarget;
  const form = new FormData(formElement);
  showStatus("#login-error", "");
  try {
    const response = await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username: form.get("username"), password: form.get("password") }),
    });
    sessionStorage.setItem("pos-token", response.token);
    formElement.reset();
    setSession(response.user);
  } catch (error) {
    showStatus("#login-error", error.message, true);
  }
});

$("#logout").addEventListener("click", async () => {
  try { await api("/api/auth/logout", { method: "POST" }); } catch { /* local logout remains available */ }
  sessionStorage.removeItem("pos-token");
  setSession(null);
  clearCart();
});

// ---------- Promociones de pantalla (usa /api/promotions/admin, que ya existía) ----------
let promotionsCache = [];

function promotionFormData(promotion, overrides = {}) {
  const form = new FormData();
  const values = { ...promotion, ...overrides };
  for (const key of ["title", "subtitle", "validity", "file_type"]) form.append(key, values[key] ?? "");
  form.append("duration_seconds", String(values.duration_seconds));
  form.append("display_order", String(values.display_order));
  if (values.active) form.append("active", "on");
  return form;
}

function resetPromotionForm() {
  $("#promotion-form").reset();
  $("#promotion-id").value = "";
  $("#promotion-form-summary").textContent = "Nueva promoción";
  $("#cancel-promotion-edit").hidden = true;
}

function editPromotion(promotion) {
  $("#promotion-id").value = promotion.id;
  $("#promotion-title").value = promotion.title;
  $("#promotion-subtitle").value = promotion.subtitle ?? "";
  $("#promotion-validity").value = promotion.validity ?? "";
  $("#promotion-file-type").value = promotion.file_type;
  $("#promotion-file").value = "";
  $("#promotion-duration").value = String(promotion.duration_seconds);
  $("#promotion-order").value = String(promotion.display_order);
  $("#promotion-active").checked = Boolean(promotion.active);
  $("#promotion-form-summary").textContent = `Editar: ${promotion.title}`;
  $("#cancel-promotion-edit").hidden = false;
  $("#promotion-form-disclosure").open = true;
  $("#promotion-title").focus();
}

function renderPromotions() {
  const list = $("#promotions-list");
  list.replaceChildren();
  if (!promotionsCache.length) {
    const row = node("tr");
    const cell = node("td", "muted", "No hay promociones cargadas. La pantalla del cliente muestra la bienvenida fija.");
    cell.colSpan = 8;
    row.append(cell);
    list.append(row);
    return;
  }
  for (const promotion of promotionsCache) {
    const row = node("tr");
    if (!promotion.active) row.className = "fila-inactiva";
    const preview = node("td");
    const media = node(promotion.file_type === "video" ? "video" : "img", "promo-thumb");
    media.src = promotion.url;
    if (promotion.file_type === "video") { media.muted = true; media.preload = "metadata"; } else media.alt = promotion.title;
    preview.append(media);
    const title = node("td");
    title.append(node("strong", "", promotion.title));
    if (promotion.subtitle) title.append(node("small", "promo-subtitulo", promotion.subtitle));
    const state = node("td");
    state.append(node("span", promotion.active ? "badge badge-ok" : "badge badge-inactivo", promotion.active ? "Activa" : "Inactiva"));
    const actions = node("td", "acciones");
    const edit = node("button", "text-button", "Editar");
    edit.type = "button";
    edit.addEventListener("click", () => editPromotion(promotion));
    const toggle = node("button", "text-button", promotion.active ? "Desactivar" : "Activar");
    toggle.type = "button";
    toggle.addEventListener("click", () => savePromotionForm(promotion.id, promotionFormData(promotion, { active: !promotion.active })));
    const remove = node("button", "text-button", "Eliminar");
    remove.type = "button";
    remove.addEventListener("click", () => deletePromotion(promotion));
    actions.append(edit, toggle, remove);
    row.append(preview, title, node("td", "", promotion.validity || "—"), node("td", "", promotion.file_type === "video" ? "Video" : "Imagen"),
      node("td", "", `${promotion.duration_seconds} s`), node("td", "", String(promotion.display_order)), state, actions);
    list.append(row);
  }
}

async function loadPromotions() {
  if (currentUser?.role !== "admin") return;
  showStatus("#promotion-status", "Cargando promociones…");
  try {
    const { results } = await api("/api/promotions/admin");
    promotionsCache = results;
    $("#promotion-storage-notice").hidden = true;
    $("#promotion-form-disclosure").hidden = false;
    renderPromotions();
    showStatus("#promotion-status", "");
  } catch (error) {
    // Sin R2 (binding MEDIA) el servidor responde 503: se explica y no se ofrece un formulario que fallaría.
    promotionsCache = [];
    renderPromotions();
    $("#promotion-storage-notice").textContent = `${error.message} Para activarlo sigue la guía «Cómo activar R2» del documento de cambios.`;
    $("#promotion-storage-notice").hidden = false;
    $("#promotion-form-disclosure").hidden = true;
    showStatus("#promotion-status", "");
  }
}

async function savePromotionForm(id, form) {
  showStatus("#promotion-status", "Guardando promoción…");
  try {
    await api(id ? `/api/promotions/admin/${encodeURIComponent(id)}` : "/api/promotions/admin", { method: id ? "PATCH" : "POST", body: form });
    resetPromotionForm();
    $("#promotion-form-disclosure").open = false;
    await loadPromotions();
    showStatus("#promotion-status", "Promoción guardada. La pantalla del cliente la toma en su próxima actualización.");
  } catch (error) {
    showStatus("#promotion-status", error.message, true);
  }
}

async function deletePromotion(promotion) {
  if (!window.confirm(`¿Eliminar la promoción «${promotion.title}» y su archivo?`)) return;
  try {
    await api(`/api/promotions/admin/${encodeURIComponent(promotion.id)}`, { method: "DELETE" });
    await loadPromotions();
    showStatus("#promotion-status", "Promoción eliminada.");
  } catch (error) {
    showStatus("#promotion-status", error.message, true);
  }
}

$("#promotion-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const id = $("#promotion-id").value;
  if (!id && !$("#promotion-file").files.length) {
    showStatus("#promotion-status", "Selecciona un archivo para la nueva promoción.", true);
    return;
  }
  void savePromotionForm(id, new FormData(event.currentTarget));
});
$("#cancel-promotion-edit").addEventListener("click", resetPromotionForm);
$("#refresh-promotions").addEventListener("click", () => void loadPromotions());

// ---------- Atajos de teclado (mismos que static/js/pos.js de la referencia) ----------
// F2 o Ctrl/Cmd+K: buscador · Enter en el buscador: agrega el producto si el código coincide exacto o hay un solo resultado
// F4: ir al pago (como abrir el cobro de la referencia; no cobra solo) · Enter en un monto de pago: Cobrar · Esc: vuelve al buscador.
function exactProductMatch(results, term) {
  const wanted = String(term ?? "").trim().toLowerCase();
  if (!wanted || !Array.isArray(results)) return null;
  const exact = results.filter((product) => [product.sku, product.barcode]
    .some((code) => code && String(code).trim().toLowerCase() === wanted));
  if (exact.length === 1) return exact[0];
  return results.length === 1 ? results[0] : null;
}

function cashierScreenActive() {
  return Boolean(currentUser) && !$("#app-panel-caja").hidden && !document.querySelector("dialog[open]");
}

function focusProductSearch() {
  const input = $("#product-query");
  input.focus();
  input.select();
}

async function addProductFromSearch() {
  const input = $("#product-query");
  const term = input.value.trim();
  if (term.length < 2) return;
  clearTimeout(searchTimer);
  try {
    const { results } = await api(`/api/products?q=${encodeURIComponent(term)}`);
    const match = exactProductMatch(results, term);
    if (match && match.stock > 0) {
      addProduct(match, 1);
      input.value = "";
      $("#product-results").replaceChildren();
      return;
    }
    await searchProducts(term);
    if (match) showStatus("#checkout-status", `${match.name} no tiene stock disponible.`, true);
  } catch (error) {
    showStatus("#checkout-status", error.message, true);
  }
}

function goToPayment() {
  if ($("#checkout").disabled) {
    showStatus("#checkout-status", "Agrega productos válidos al carrito antes de pagar.", true);
    return;
  }
  const amount = document.querySelector("#payment-rows .payment-amount");
  amount?.scrollIntoView({ block: "center", behavior: "smooth" });
  amount?.focus();
  amount?.select();
}

$("#product-query").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    void addProductFromSearch();
  } else if (event.key === "Escape") {
    $("#product-results").replaceChildren();
  }
});
$("#payment-rows").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && event.target.classList.contains("payment-amount")) {
    event.preventDefault();
    if (!$("#checkout").disabled) $("#checkout").click();
  }
});
document.addEventListener("keydown", (event) => {
  const ctrlK = (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k";
  if ((event.key === "F2" || ctrlK) && cashierScreenActive()) {
    event.preventDefault();
    focusProductSearch();
  } else if (event.key === "F4" && cashierScreenActive()) {
    event.preventDefault();
    goToPayment();
  } else if (event.key === "Escape" && currentUser && !$("#app-panel-caja").hidden) {
    // Los <dialog> ya se cierran con Esc; aquí solo se devuelve el foco al buscador.
    setTimeout(() => { if (!document.querySelector("dialog[open]")) $("#product-query").focus(); }, 0);
  }
});

$("#product-query").addEventListener("input", (event) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => searchProducts(event.target.value), 180);
});
$("#writeoff-product-query").addEventListener("input", (event) => {
  clearTimeout(writeoffSearchTimer);
  // currentTarget ya es null cuando corre el setTimeout: se lee el valor antes.
  const query = event.currentTarget.value;
  writeoffSearchTimer = setTimeout(() => searchWriteoffProducts(query), 180);
});
$("#writeoff-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget; // tras un await, currentTarget ya es null
  const product = $("#writeoff-product").selectedOptions[0];
  if (!product?.value) return showStatus("#writeoff-status", "Selecciona un producto activo.", true);
  if (!window.confirm("¿Confirmas descontar esta cantidad del stock y registrar la merma?")) return;
  writeoffRequestId ||= crypto.randomUUID();
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  showStatus("#writeoff-status", "Registrando merma…");
  try {
    const result = await api("/api/inventory/write-offs", {
      method: "POST",
      body: JSON.stringify({
        request_id: writeoffRequestId,
        product_id: product.value,
        quantity: Number($("#writeoff-quantity").value),
        reason: $("#writeoff-reason").value,
        observation: $("#writeoff-observation").value.trim(),
      }),
    });
    writeoffRequestId = null;
    form.reset();
    $("#writeoff-quantity").value = "1";
    $("#writeoff-product").replaceChildren(new Option("Busca y selecciona un producto", ""));
    showStatus("#writeoff-status", `Merma registrada: ${result.previous_stock} → ${result.new_stock} unidades.`);
    $("#writeoff-product-query").focus();
  } catch (error) {
    showStatus("#writeoff-status", error.message, true);
  } finally {
    button.disabled = false;
  }
});
$("#ticket-form").addEventListener("submit", importTicket);
$("#ticket-code").addEventListener("input", (event) => uppercaseTicketCode(event.currentTarget));
$("#checkout").addEventListener("click", checkout);
$("#ticket-edit-confirmed").addEventListener("change", () => renderCart(false));
$("#clear-cart").addEventListener("click", clearCart);
$("#refresh-history").addEventListener("click", loadHistory);
$("#sales-history-sort").addEventListener("change", renderSaleHistory);
$("#close-receipt").addEventListener("click", () => $("#receipt-dialog").close());

$("#print-receipt").addEventListener("click", () => {
  // Misma técnica que los reportes: oculta todo lo demás con CSS y usa el diálogo de impresión del navegador.
  // El navegador (o el controlador de la impresora térmica) decide el papel: 80 mm por defecto, ver styles.css.
  document.body.dataset.printReceipt = "1";
  window.addEventListener("afterprint", () => delete document.body.dataset.printReceipt, { once: true });
  window.print();
  setTimeout(() => delete document.body.dataset.printReceipt, 60_000);
});
$("#close-void").addEventListener("click", () => $("#void-dialog").close());
$("#void-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!activeVoidSaleId) return;
  const body = {
    motivo_predefinido: $("#void-category").value,
    motivo: $("#void-detail").value.trim(),
  };
  if (currentUser?.role !== "admin") {
    body.admin_usuario = $("#void-admin-username").value.trim();
    body.admin_password = $("#void-admin-password").value;
  }
  const submit = event.currentTarget.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const sale = await api(`/api/sales/${encodeURIComponent(activeVoidSaleId)}/void`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    $("#void-dialog").close();
    activeVoidSaleId = null;
    await loadHistory();
    await openReceipt(sale.id);
  } catch (error) {
    showStatus("#void-status", error.message, true);
  } finally {
    submit.disabled = false;
  }
});
$("#product-form").addEventListener("submit", saveProduct);
$("#cancel-product-edit").addEventListener("click", () => setProductForm());
$("#refresh-inventory").addEventListener("click", () => loadInventory());
document.querySelectorAll(".lookup-form").forEach((form) => form.addEventListener("submit", createLookup));
$("#admin-product-query").addEventListener("input", (event) => {
  clearTimeout(adminSearchTimer);
  adminSearchTimer = setTimeout(() => loadInventory(event.target.value), 180);
});
$("#preview-import").addEventListener("click", previewCatalogImport);
$("#apply-import").addEventListener("click", applyCatalogImport);
$("#preview-stock-import").addEventListener("click", previewStockImport);
$("#apply-stock-import").addEventListener("click", applyStockImport);
$("#stock-file").addEventListener("change", () => {
  $("#stock-import-mode").value = "";
  invalidateStockImportPreview();
});
$("#stock-import-mode").addEventListener("change", invalidateStockImportPreview);
$("#stock-source").addEventListener("input", invalidateStockImportPreview);
$("#stock-verified").addEventListener("change", invalidateStockImportPreview);
$("#close-catalog-history").addEventListener("click", () => $("#catalog-history-dialog").close());
$("#general-discount").addEventListener("change", () => {
  if ($("#general-discount").value) {
    $("#discount-percent").value = "";
    $("#discount-amount").value = "";
  }
  requestId = null;
  refreshQuote();
});
for (const selector of ["#discount-percent", "#discount-amount"]) {
  $(selector).addEventListener("input", (event) => {
    if (event.target.value) {
      $("#general-discount").value = "";
      const other = selector === "#discount-percent" ? "#discount-amount" : "#discount-percent";
      $(other).value = "";
    }
    requestId = null;
    refreshQuote();
  });
}
$("#add-payment").addEventListener("click", () => addPaymentRow("transferencia"));
$("#discount-rule-form").addEventListener("submit", createDiscountRule);
$("#discount-rule-scope").addEventListener("change", syncDiscountRuleScope);
syncDiscountRuleScope();
addPaymentRow("efectivo", true);

if (!hasCompletedTutorial()) openTutorial();

// La pantalla del cliente exige sesión: se abre sin «noopener» para que herede la sesión (sessionStorage) y, si ya estaba abierta, se le envía el token vigente.
// Se registra siempre (no solo si había sesión al cargar), para que funcione también después de iniciar sesión sin recargar.
document.querySelector("#open-customer-screen")?.addEventListener("click", (event) => {
  event.preventDefault();
  const token = sessionStorage.getItem("pos-token");
  const opened = window.open("/customer-screen.html", "pos-pantalla-cliente");
  if (opened && token) setTimeout(() => opened.postMessage({ type: "pos-token", token }, location.origin), 800);
});

if (sessionStorage.getItem("pos-token")) {
  api("/api/auth/me").then(({ user }) => setSession(user)).catch(() => {
    sessionStorage.removeItem("pos-token");
    setSession(null);
  });
}

// Ajuste de precios masivo (portado de apps/inventario/precios.py). El servidor recalcula todo al aplicar.
let priceAdjustmentPreviewKey = "";

function priceAdjustmentRequest() {
  const kind = $("#price-adjustment-kind").value;
  const up = $("#price-adjustment-direction").value === "aumentar";
  const body = {
    tipo: kind,
    alcance: $("#price-adjustment-scope").value,
    categoria_id: $("#price-adjustment-category").value,
    omitir: $("#price-adjustment-protect").checked ? "1" : "0",
  };
  if (kind === "margen") {
    body.sentido = up ? "subir" : "bajar";
    body.porcentaje = $("#price-adjustment-value").value.trim();
  } else {
    body.sentido = up ? "aumentar" : "disminuir";
    body.campo = $("#price-adjustment-field").value;
    body.tipo_valor = $("#price-adjustment-mode").value;
    body.valor = $("#price-adjustment-value").value.trim();
  }
  return body;
}

function syncPriceAdjustmentForm() {
  const kind = $("#price-adjustment-kind").value;
  for (const field of document.querySelectorAll("[data-price-kind]")) field.hidden = field.dataset.priceKind !== kind;
  $("#price-adjustment-category-field").hidden = $("#price-adjustment-scope").value !== "categoria";
  const amount = kind === "personalizado" && $("#price-adjustment-mode").value === "monto";
  $("#price-adjustment-value-label").textContent = amount ? "Monto ($ CLP)" : "Porcentaje (%)";
  // Cualquier cambio invalida la vista previa: hay que volver a comprobar antes de aplicar.
  priceAdjustmentPreviewKey = "";
  $("#apply-price-adjustment").disabled = true;
}

function renderPriceAdjustmentPreview(result, applied = false) {
  $("#price-adjustment-preview").hidden = false;
  $("#price-adjustment-preview-title").textContent = applied ? "Cambios aplicados" : "Vista previa";
  const parts = [`${result.regla}${result.categoria ? ` · categoría ${result.categoria}` : " · todos los productos"}.`,
    `${result.total} producto(s) ${applied ? "cambiaron" : "cambiarían"} de precio`];
  if (result.omitidos) parts.push(`${result.omitidos} omitido(s) por protección`);
  if (result.sin_costo) parts.push(`${result.sin_costo} sin costo verificado (no se ajustan)`);
  if (result.total > result.filas.length) parts.push(`se muestran los primeros ${result.filas.length}`);
  $("#price-adjustment-preview-summary").textContent = parts.join(" · ") + ".";
  const rows = result.filas.map((row) => {
    const tr = node("tr");
    tr.append(node("td", "", row.sku), node("td", "", row.nombre), node("td", "", row.categoria || "—"),
      node("td", "numeric", money(row.anterior)), node("td", "numeric", money(row.nuevo)));
    return tr;
  });
  if (!rows.length) {
    const tr = node("tr");
    const td = node("td", "muted", "Ningún producto cambiaría de precio con esta regla.");
    td.colSpan = 5;
    tr.append(td);
    rows.push(tr);
  }
  $("#price-adjustment-preview-rows").replaceChildren(...rows);
}

async function loadPriceAdjustments() {
  if (currentUser?.role !== "admin") return;
  try {
    const [categories, history] = await Promise.all([api("/api/categories"), api("/api/price-adjustments")]);
    const select = $("#price-adjustment-category");
    const selected = select.value;
    const empty = node("option", "", "— Elige la categoría —");
    empty.value = "";
    select.replaceChildren(empty, ...categories.results.filter((item) => item.active).map((item) => {
      const option = node("option", "", item.name);
      option.value = item.id;
      return option;
    }));
    select.value = selected;
    const rows = history.ajustes.map((item) => {
      const tr = node("tr");
      const sample = node("td");
      if (item.detalle.length) {
        const details = node("details");
        details.append(node("summary", "", `${item.detalle.length} ejemplo(s)`),
          node("p", "muted", item.detalle.map((row) => `${row.sku || row.nombre}: ${money(row.anterior)} → ${money(row.nuevo)}`).join(" · ")));
        sample.append(details);
      }
      tr.append(node("td", "", formatDate(item.created_at)), node("td", "", item.created_by), node("td", "", item.rule),
        node("td", "", item.scope === "categoria" ? `Categoría: ${item.category_name}` : "Todos"),
        node("td", "numeric", String(item.affected_products)), node("td", "numeric", String(item.skipped_products)), sample);
      return tr;
    });
    if (!rows.length) {
      const tr = node("tr");
      const td = node("td", "muted", "Aún no hay ajustes de precios.");
      td.colSpan = 7;
      tr.append(td);
      rows.push(tr);
    }
    $("#price-adjustment-history").replaceChildren(...rows);
  } catch (error) {
    showStatus("#price-adjustment-status", error.message, true);
  }
}

for (const id of ["#price-adjustment-kind", "#price-adjustment-scope", "#price-adjustment-category", "#price-adjustment-field", "#price-adjustment-direction", "#price-adjustment-mode", "#price-adjustment-protect"]) {
  $(id).addEventListener("change", syncPriceAdjustmentForm);
}
$("#price-adjustment-value").addEventListener("input", syncPriceAdjustmentForm);
$("#refresh-price-adjustments").addEventListener("click", () => void loadPriceAdjustments());

$("#price-adjustment-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const body = priceAdjustmentRequest();
  showStatus("#price-adjustment-status", "Calculando vista previa…");
  try {
    const result = await api("/api/price-adjustments/preview", { method: "POST", body: JSON.stringify(body) });
    renderPriceAdjustmentPreview(result);
    priceAdjustmentPreviewKey = result.total ? JSON.stringify(body) : "";
    $("#apply-price-adjustment").disabled = !result.total;
    showStatus("#price-adjustment-status", `Vista previa: ${result.total} producto(s) cambiarían de precio. Revisa y luego aplica.`);
  } catch (error) {
    $("#price-adjustment-preview").hidden = true;
    showStatus("#price-adjustment-status", `No se pudo calcular la vista previa: ${error.message}`, true);
  }
});

$("#apply-price-adjustment").addEventListener("click", async () => {
  const body = priceAdjustmentRequest();
  if (!priceAdjustmentPreviewKey || priceAdjustmentPreviewKey !== JSON.stringify(body)) {
    showStatus("#price-adjustment-status", "Vuelve a calcular la vista previa antes de aplicar.", true);
    return;
  }
  if (!window.confirm("¿Aplicar este ajuste de precios? Quedará registrado en el historial y en Auditoría.")) return;
  $("#apply-price-adjustment").disabled = true;
  try {
    const result = await api("/api/price-adjustments", { method: "POST", body: JSON.stringify(body) });
    priceAdjustmentPreviewKey = "";
    renderPriceAdjustmentPreview(result, true);
    showStatus("#price-adjustment-status", result.mensaje);
    await loadPriceAdjustments();
  } catch (error) {
    showStatus("#price-adjustment-status", `No se pudo aplicar el ajuste: ${error.message}`, true);
  }
});

// ---------- Edición de precios en tabla (como «Edición individual en tabla» de la referencia) ----------
// Usa el mismo PATCH /api/products/:id que la edición individual: el servidor valida, guarda historial y auditoría.
let priceTableRows = [];
let priceTableTimer = null;
let priceTableSaving = false;

function priceTableChanged() {
  return priceTableRows.filter((row) => row.cost !== row.product.cost_price_clp || row.sale !== row.product.sale_price_clp);
}

function parseClp(value) {
  const text = String(value).trim();
  if (text === "") return null;
  const number = Number(text);
  return Number.isInteger(number) && number >= 0 ? number : Number.NaN;
}

function updatePriceTableState() {
  const changed = priceTableChanged();
  const invalid = changed.some((row) => Number.isNaN(row.cost) || Number.isNaN(row.sale) || row.cost === null || row.sale === null);
  for (const row of priceTableRows) {
    const isChanged = changed.includes(row);
    row.tr.classList.toggle("changed", isChanged);
    if (isChanged) row.tr.classList.remove("saved");
    const margin = row.sale > 0 && Number.isInteger(row.cost) ? Math.round(((row.sale - row.cost) / row.sale) * 1000) / 10 : null;
    row.margin.textContent = margin === null ? "—" : `${margin.toLocaleString("es-CL")}%`;
    row.margin.classList.toggle("margin-low", margin !== null && margin < 0);
  }
  $("#price-table-save").disabled = priceTableSaving || !changed.length || invalid;
  $("#price-table-discard").disabled = priceTableSaving || !changed.length;
  $("#price-table-save").textContent = changed.length ? `Guardar ${changed.length} cambio(s)` : "Guardar cambios";
  if (invalid) showStatus("#price-table-status", "Revisa los valores: costo y venta deben ser pesos enteros, y el costo no puede quedar vacío.", true);
}

async function loadPriceTableCategories() {
  const select = $("#price-table-category");
  const selected = select.value;
  const categories = await api("/api/categories");
  const all = node("option", "", "Todas");
  all.value = "";
  select.replaceChildren(all, ...categories.results.filter((item) => item.active).map((item) => {
    const option = node("option", "", item.name);
    option.value = item.id;
    return option;
  }));
  select.value = selected;
}

async function loadPriceTable({ force = false } = {}) {
  if (currentUser?.role !== "admin") return;
  if (!force && priceTableChanged().length
    && !window.confirm("Hay cambios sin guardar en la tabla. ¿Descartarlos y recargar?")) return;
  showStatus("#price-table-status", "Cargando productos…");
  try {
    await loadPriceTableCategories();
    const params = new URLSearchParams();
    const query = $("#price-table-query").value.trim();
    if (query.length >= 2) params.set("q", query);
    if ($("#price-table-category").value) params.set("category_id", $("#price-table-category").value);
    const data = await api(`/api/products?${params}`);
    renderPriceTable(data.results);
    $("#price-table-count").textContent = data.results.length >= 100
      ? "Se muestran los primeros 100 productos. Filtra por nombre o categoría para ver otros."
      : `${data.results.length} producto(s).`;
    showStatus("#price-table-status", "");
  } catch (error) {
    showStatus("#price-table-status", error.message, true);
  }
}

function renderPriceTable(products) {
  priceTableRows = products.map((product) => {
    const tr = node("tr");
    const row = { product, tr, cost: product.cost_price_clp, sale: product.sale_price_clp, error: node("span", "row-error") };
    const nameCell = node("td", "", product.name);
    nameCell.append(row.error);
    const input = (key, label) => {
      const field = node("input");
      field.type = "number";
      field.min = "0";
      field.step = "1";
      field.inputMode = "numeric";
      field.value = row[key] ?? "";
      field.placeholder = key === "cost" ? "Sin verificar" : "";
      field.setAttribute("aria-label", `${label} de ${product.name}`);
      field.addEventListener("input", () => {
        row[key] = parseClp(field.value);
        row.error.textContent = "";
        row.tr.classList.remove("failed");
        updatePriceTableState();
      });
      const cell = node("td", "numeric");
      cell.append(field);
      return cell;
    };
    row.margin = node("td", "numeric");
    tr.append(node("td", "", product.sku || product.barcode || "—"), nameCell, node("td", "", product.category || "—"),
      node("td", "numeric", String(product.current_stock ?? product.stock ?? "")), input("cost", "Costo"), input("sale", "Precio de venta"), row.margin);
    return row;
  });
  if (!priceTableRows.length) {
    const tr = node("tr");
    const td = node("td", "muted", "No hay productos con ese filtro.");
    td.colSpan = 7;
    tr.append(td);
    $("#price-table-rows").replaceChildren(tr);
  } else {
    $("#price-table-rows").replaceChildren(...priceTableRows.map((row) => row.tr));
  }
  updatePriceTableState();
}

async function savePriceTable() {
  const changed = priceTableChanged();
  const reason = $("#price-table-reason").value.trim();
  if (!changed.length) return;
  if (!reason) {
    showStatus("#price-table-status", "Escribe el motivo del cambio antes de guardar.", true);
    $("#price-table-reason").focus();
    return;
  }
  const belowCost = changed.filter((row) => row.sale < row.cost).length;
  const question = `¿Guardar ${changed.length} cambio(s) de precio?`
    + (belowCost ? `\n\nAtención: ${belowCost} producto(s) quedarían con venta bajo el costo.` : "");
  if (!window.confirm(question)) return;
  priceTableSaving = true;
  updatePriceTableState();
  let saved = 0;
  const failed = [];
  for (const row of changed) {
    showStatus("#price-table-status", `Guardando ${saved + failed.length + 1} de ${changed.length}…`);
    try {
      const product = await api(`/api/products/${encodeURIComponent(row.product.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ cost_price_clp: row.cost, sale_price_clp: row.sale, reason }),
      });
      row.product = { ...row.product, cost_price_clp: product.cost_price_clp, sale_price_clp: product.sale_price_clp };
      row.tr.classList.add("saved");
      saved += 1;
    } catch (error) {
      row.error.textContent = error.message;
      row.tr.classList.add("failed");
      failed.push(row);
    }
  }
  priceTableSaving = false;
  updatePriceTableState();
  showStatus("#price-table-status", failed.length
    ? `Se guardaron ${saved} de ${changed.length}. ${failed.length} no se guardaron: revisa el motivo en cada fila marcada en rojo.`
    : `Listo: ${saved} producto(s) actualizados. Quedó registro en el historial de precios y en Auditoría.`, Boolean(failed.length));
}

$("#price-table-query").addEventListener("input", () => {
  clearTimeout(priceTableTimer);
  priceTableTimer = setTimeout(() => loadPriceTable(), 300);
});
$("#price-table-category").addEventListener("change", () => loadPriceTable());
$("#price-table-filter").addEventListener("submit", (event) => {
  event.preventDefault();
  void loadPriceTable();
});
$("#price-table-refresh").addEventListener("click", () => loadPriceTable());
$("#price-table-save").addEventListener("click", savePriceTable);
$("#price-table-discard").addEventListener("click", () => {
  for (const row of priceTableRows) {
    row.cost = row.product.cost_price_clp;
    row.sale = row.product.sale_price_clp;
  }
  renderPriceTable(priceTableRows.map((row) => row.product));
  showStatus("#price-table-status", "Cambios descartados.");
});

// =====================================================================================
// Mejoras del POS (2026-12-07). Detalle de cada una en MEJORAS_POS.md.
// =====================================================================================

// ---------- 1. Venta en espera ----------
// Se guarda en este navegador (localStorage), separada por usuario. Al retomarla se vuelve a cotizar con precios y stock actuales.
const HELD_LIMIT = 10;
const heldKey = () => `pos-held-sales:${currentUser?.id ?? "anon"}`;
function readHeldSales() {
  try { return JSON.parse(localStorage.getItem(heldKey()) || "[]"); } catch { return []; }
}
function writeHeldSales(list) {
  localStorage.setItem(heldKey(), JSON.stringify(list.slice(0, HELD_LIMIT)));
  renderHeldSales();
}
function renderHeldSales() {
  const held = currentUser ? readHeldSales() : [];
  $("#held-sales").hidden = !held.length;
  const list = $("#held-sales-list");
  list.replaceChildren();
  for (const sale of held) {
    const row = node("li", "held-sale");
    const units = sale.items.reduce((sum, item) => sum + item.quantity, 0);
    const label = node("span", "", `${new Date(sale.at).toLocaleTimeString("es-CL", { hour: "2-digit", minute: "2-digit" })} · ${units} unidad(es)${sale.customer ? ` · ${sale.customer.name}` : ""}${sale.ticket ? ` · Ticket ${sale.ticket}` : ""}${sale.total != null ? ` · ${money(sale.total)}` : ""}`);
    const resume = node("button", "button button-small", "Retomar");
    resume.type = "button";
    resume.addEventListener("click", () => resumeHeldSale(sale.id));
    const discard = node("button", "text-button", "Descartar");
    discard.type = "button";
    discard.addEventListener("click", () => {
      if (!window.confirm("¿Descartar esta venta en espera? Los productos no se cobraron.")) return;
      writeHeldSales(readHeldSales().filter((item) => item.id !== sale.id));
    });
    row.append(label, resume, discard);
    list.append(row);
  }
}
function snapshotCart() {
  return {
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    items: [...cart.values()],
    excluded: [...excludedProducts],
    ticket: activeTicket,
    ticketNeedsConfirmation: activeTicketNeedsConfirmation,
    generalDiscount: $("#general-discount").value,
    discountPercent: $("#discount-percent").value,
    discountAmount: $("#discount-amount").value,
    customer: saleCustomer,
    total: currentQuote?.total_clp ?? null,
  };
}
function holdCurrentSale({ silent = false } = {}) {
  if (!cart.size) return false;
  const held = readHeldSales();
  if (held.length >= HELD_LIMIT) {
    showStatus("#checkout-status", `Ya hay ${HELD_LIMIT} ventas en espera. Retoma o descarta alguna primero.`, true);
    return false;
  }
  const snapshot = snapshotCart();
  writeHeldSales([snapshot, ...held]);
  clearCart(false);
  const units = snapshot.items.reduce((sum, item) => sum + item.quantity, 0);
  void updateCustomerDisplay({ type: "pausada", n_items: units, hora: new Date().toLocaleTimeString("es-CL", { hour: "2-digit", minute: "2-digit" }) }).catch(() => {});
  if (!silent) showStatus("#checkout-status", "Venta puesta en espera. Puedes atender al siguiente cliente y retomarla arriba.");
  return true;
}
function resumeHeldSale(id) {
  const held = readHeldSales();
  const sale = held.find((item) => item.id === id);
  if (!sale) return;
  if (cart.size && !window.confirm("El carrito actual se pondrá en espera para retomar la otra venta. ¿Continuar?")) return;
  if (cart.size && !holdCurrentSale({ silent: true })) return;
  writeHeldSales(readHeldSales().filter((item) => item.id !== id));
  cart.clear();
  excludedProducts.clear();
  for (const item of sale.items) cart.set(item.id, item);
  for (const productId of sale.excluded ?? []) excludedProducts.add(productId);
  activeTicket = sale.ticket;
  activeTicketNeedsConfirmation = Boolean(sale.ticketNeedsConfirmation);
  $("#ticket-edit-confirmed").checked = false;
  $("#general-discount").value = sale.generalDiscount ?? "";
  $("#discount-percent").value = sale.discountPercent ?? "";
  $("#discount-amount").value = sale.discountAmount ?? "";
  requestId = null;
  currentQuote = null;
  selectSaleCustomer(sale.customer ?? null);
  renderCart();
  showStatus("#checkout-status", "Venta retomada. Se recalcularon precios y stock actuales.");
}
$("#hold-sale").addEventListener("click", () => holdCurrentSale());

// ---------- 2. Inicio con gráficos ----------
async function loadHomeCharts() {
  const today = santiagoToday();
  const from = new Date(`${today}T12:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 6);
  const desde = from.toISOString().slice(0, 10);
  try {
    const report = await api(`/api/reports/sales?desde=${desde}&hasta=${today}`);
    const chart = $("#home-chart-days");
    chart.replaceChildren();
    const maximum = Math.max(1, ...report.per_day.map((day) => day.total));
    for (const day of report.per_day) {
      const column = node("div", "bar-column");
      const bar = node("div", "bar");
      bar.style.height = `${Math.max(day.total ? 3 : 0, Math.round(day.total / maximum * 100))}%`;
      bar.title = `${day.date}: ${money(day.total)} en ${day.count} venta(s)`;
      const value = node("span", "bar-value", day.total ? money(day.total).replace("$", "$​") : "—");
      const label = node("span", "bar-label", new Date(`${day.date}T12:00:00Z`).toLocaleDateString("es-CL", { weekday: "short", day: "numeric", timeZone: "UTC" }));
      column.append(value, bar, label);
      chart.append(column);
    }
    const week = report.per_day.reduce((sum, day) => sum + day.total, 0);
    $("#home-chart-days-note").textContent = `Total de la semana: ${money(week)} · ${report.metrics.completed_count} venta(s).`;
    const top = $("#home-top-products");
    top.replaceChildren();
    for (const product of report.top_products.slice(0, 5)) {
      const item = node("li");
      item.append(node("span", "", product.name), node("strong", "", `${product.quantity} u.`));
      top.append(item);
    }
    if (!report.top_products.length) top.append(node("li", "muted", "Aún no hay ventas esta semana."));
    const low = $("#home-low-stock-list");
    low.replaceChildren();
    for (const product of report.low_stock.slice(0, 6)) {
      const item = node("li", product.current_stock === 0 ? "out" : "");
      item.append(node("span", "", product.name), node("strong", "", `${product.current_stock} / mín. ${product.minimum_stock}`));
      low.append(item);
    }
    if (!report.low_stock.length) low.append(node("li", "muted", "Todo el stock está sobre el mínimo."));
    else if (report.low_stock.length > 6) low.append(node("li", "muted", `y ${report.low_stock.length - 6} más…`));
  } catch (error) {
    $("#home-chart-days").replaceChildren(node("p", "error", `No se pudieron cargar los gráficos: ${error.message}`));
  }
}

// ---------- 3. Apertura de caja ----------
async function checkCashOpening() {
  if (!currentUser) return;
  try {
    const status = await api("/api/cash/status");
    const open = Boolean(status.apertura);
    $("#cash-open-banner").hidden = open && currentUser.role !== "admin";
    $("#cash-open-banner").classList.toggle("cash-banner-ok", open);
    $("#cash-open-text").textContent = open
      ? `Caja abierta hoy con ${money(status.apertura.opening_cash_clp)} por ${status.apertura.opened_by}.`
      : "La caja de hoy todavía no está abierta. Registra el fondo inicial para que el cierre pueda cuadrar el efectivo.";
    $("#open-cash").textContent = open ? "Corregir fondo" : "Abrir caja";
    $("#open-cash").hidden = open && currentUser.role !== "admin";
  } catch {
    $("#cash-open-banner").hidden = true;
  }
}
$("#open-cash").addEventListener("click", () => {
  $("#cash-open-amount").value = "";
  $("#cash-open-note").value = "";
  showStatus("#cash-open-status", "");
  $("#cash-open-dialog").showModal();
  $("#cash-open-amount").focus();
});
$("#close-cash-open").addEventListener("click", () => $("#cash-open-dialog").close());
$("#cash-open-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/api/cash/open", {
      method: "POST",
      body: JSON.stringify({ fondo_inicial: Number($("#cash-open-amount").value), nota: $("#cash-open-note").value }),
    });
    $("#cash-open-dialog").close();
    await checkCashOpening();
  } catch (error) {
    showStatus("#cash-open-status", error.message, true);
  }
});
function renderCashSection(container, cash) {
  const counted = cash.efectivo_contado != null;
  const definitions = [
    ["Fondo inicial", cash.apertura ? money(cash.fondo_inicial) : "Sin apertura", cash.apertura ? `Abrió ${cash.apertura.opened_by}` : "No se registró apertura ese día"],
    ["Efectivo de ventas", money(cash.efectivo_ventas), `${cash.pagos_en_efectivo} pago(s) en efectivo`],
    ["Devoluciones", money(cash.total_devoluciones), `${cash.cantidad_devoluciones} · en efectivo ${money(cash.devoluciones_efectivo)}`],
    ["Efectivo esperado", money(cash.efectivo_esperado), "Fondo + efectivo − devoluciones en efectivo"],
  ];
  if (counted) {
    const diff = cash.diferencia;
    definitions.push(["Efectivo contado", money(cash.efectivo_contado), diff === 0 ? "Cuadra exacto" : diff > 0 ? `Sobran ${money(diff)}` : `Faltan ${money(-diff)}`]);
  } else if (cash.ultimo_arqueo) {
    definitions.push(["Último arqueo", money(cash.ultimo_arqueo.counted_cash_clp), `Diferencia ${money(cash.ultimo_arqueo.difference_clp)}`]);
  }
  const title = node("h3", "", "Caja y arqueo");
  container.append(title, reportMetricCards(cash, definitions));
  if (counted && cash.diferencia !== 0) {
    container.append(node("p", "report-warning", cash.diferencia > 0
      ? `Hay ${money(cash.diferencia)} más de lo esperado en la caja.`
      : `Faltan ${money(-cash.diferencia)} en la caja respecto de lo esperado.`));
  }
}

// ---------- 4. Clientes ----------
let customerSearchTimer = null;
function selectSaleCustomer(customer) {
  saleCustomer = customer ? { id: customer.id, name: customer.name, rut: customer.rut, business_name: customer.business_name, activity: customer.activity, address: customer.address } : null;
  $("#customer-picker").hidden = Boolean(saleCustomer);
  $("#customer-selected").hidden = !saleCustomer;
  $("#customer-selected-name").textContent = saleCustomer?.name ?? "";
  $("#customer-selected-rut").textContent = saleCustomer?.rut ?? "";
  $("#customer-results").replaceChildren();
  $("#customer-query").value = "";
  // Si el cliente tiene datos de factura, se dejan listos (solo se usan si eliges «Factura»).
  if (saleCustomer?.rut && saleCustomer.business_name) {
    $("#invoice-rut").value = saleCustomer.rut;
    $("#invoice-business-name").value = saleCustomer.business_name;
    $("#invoice-activity").value = saleCustomer.activity || "";
    $("#invoice-address").value = saleCustomer.address || "";
    $("#invoice-rut").dispatchEvent(new Event("input"));
  }
}
async function searchSaleCustomers(query) {
  const list = $("#customer-results");
  list.replaceChildren();
  if (query.trim().length < 2) return;
  try {
    const { results } = await api(`/api/customers?q=${encodeURIComponent(query.trim())}`);
    for (const customer of results.slice(0, 8)) {
      const item = node("li");
      const pick = node("button", "", `${customer.name}${customer.rut ? ` · ${customer.rut}` : ""}`);
      pick.type = "button";
      pick.addEventListener("click", () => selectSaleCustomer(customer));
      item.append(pick);
      list.append(item);
    }
    if (!results.length) list.append(node("li", "muted", "Sin coincidencias. Usa «Nuevo» para registrarlo."));
  } catch (error) {
    list.append(node("li", "error", error.message));
  }
}
$("#customer-query").addEventListener("input", (event) => {
  const query = event.currentTarget.value;
  clearTimeout(customerSearchTimer);
  customerSearchTimer = setTimeout(() => searchSaleCustomers(query), 200);
});
$("#customer-clear").addEventListener("click", () => selectSaleCustomer(null));
let customerDialogFromSale = false;
function openCustomerDialog(customer = null, fromSale = false) {
  customerDialogFromSale = fromSale;
  $("#customer-dialog-title").textContent = customer ? "Editar cliente" : "Nuevo cliente";
  $("#customer-id").value = customer?.id ?? "";
  $("#customer-name").value = customer?.name ?? (fromSale ? $("#customer-query").value.trim() : "");
  $("#customer-rut").value = customer?.rut ?? "";
  $("#customer-email").value = customer?.email ?? "";
  $("#customer-phone").value = customer?.phone ?? "";
  $("#customer-business").value = customer?.business_name ?? "";
  $("#customer-activity").value = customer?.activity ?? "";
  $("#customer-address").value = customer?.address ?? "";
  $("#customer-notes").value = customer?.notes ?? "";
  $("#customer-active").checked = customer ? Boolean(customer.active) : true;
  $("#customer-active-label").hidden = !customer;
  $("#customer-rut-state").textContent = "";
  showStatus("#customer-status", "");
  $("#customer-dialog").showModal();
  $("#customer-name").focus();
}
$("#new-customer").addEventListener("click", () => openCustomerDialog(null, true));
$("#customers-new").addEventListener("click", () => openCustomerDialog(null, false));
$("#close-customer").addEventListener("click", () => $("#customer-dialog").close());
$("#customer-rut").addEventListener("input", () => {
  const value = $("#customer-rut").value.trim();
  const valid = value ? normalizeRut(value) : null;
  $("#customer-rut-state").textContent = !value ? "" : valid ? "✓ válido" : "✗ dígito verificador incorrecto";
  $("#customer-rut-state").className = `rut-state ${!value ? "" : valid ? "ok" : "bad"}`;
});
$("#customer-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = $("#customer-id").value;
  const body = {
    name: $("#customer-name").value, rut: $("#customer-rut").value, email: $("#customer-email").value,
    phone: $("#customer-phone").value, business_name: $("#customer-business").value, activity: $("#customer-activity").value,
    address: $("#customer-address").value, notes: $("#customer-notes").value,
    ...(id ? { active: $("#customer-active").checked } : {}),
  };
  try {
    const saved = await api(id ? `/api/customers/${encodeURIComponent(id)}` : "/api/customers", { method: id ? "PATCH" : "POST", body: JSON.stringify(body) });
    $("#customer-dialog").close();
    if (customerDialogFromSale) selectSaleCustomer(saved);
    if (currentUser?.role === "admin" && !$("#app-panel-clientes").hidden) await loadCustomers();
  } catch (error) {
    showStatus("#customer-status", error.message, true);
  }
});
let customersTimer = null;
async function loadCustomers() {
  if (currentUser?.role !== "admin") return;
  const params = new URLSearchParams();
  if ($("#customers-query").value.trim()) params.set("q", $("#customers-query").value.trim());
  if ($("#customers-inactive").checked) params.set("inactivos", "1");
  try {
    const { results } = await api(`/api/customers?${params}`);
    const rows = results.map((customer) => {
      const tr = node("tr", customer.active ? "" : "inactive-row");
      const actions = node("td");
      const view = node("button", "text-button", "Compras");
      view.type = "button";
      view.addEventListener("click", () => showCustomerDetail(customer.id));
      const edit = node("button", "text-button", "Editar");
      edit.type = "button";
      edit.addEventListener("click", () => openCustomerDialog(customer));
      actions.append(view, edit);
      tr.append(node("td", "", `${customer.name}${customer.active ? "" : " (desactivado)"}`), node("td", "", customer.rut || "—"),
        node("td", "", [customer.email, customer.phone].filter(Boolean).join(" · ") || "—"),
        node("td", "numeric", String(customer.purchases)), node("td", "numeric", money(customer.total_clp)),
        node("td", "", customer.last_purchase ? formatDate(customer.last_purchase) : "—"), actions);
      return tr;
    });
    if (!rows.length) {
      const tr = node("tr");
      const td = node("td", "muted", "No hay clientes con ese filtro. Créalos aquí o desde la caja con «Nuevo».");
      td.colSpan = 7;
      tr.append(td);
      rows.push(tr);
    }
    $("#customers-rows").replaceChildren(...rows);
    showStatus("#customers-status", "");
  } catch (error) {
    showStatus("#customers-status", error.message, true);
  }
}
async function showCustomerDetail(id) {
  try {
    const customer = await api(`/api/customers/${encodeURIComponent(id)}`);
    const box = $("#customer-detail");
    box.replaceChildren();
    box.append(node("h3", "", `Compras de ${customer.name}`));
    const facts = [customer.rut && `RUT ${customer.rut}`, customer.business_name && `Razón social: ${customer.business_name}`, customer.email, customer.phone].filter(Boolean);
    if (facts.length) box.append(node("p", "muted", facts.join(" · ")));
    reportSection(box, "Productos que más compra", ["Producto", "SKU", "Unidades", "Total"],
      customer.top_products.map((row) => [row.name, row.sku || "—", row.quantity, money(row.total)]), "Sin compras todavía.");
    reportSection(box, "Ventas", ["Fecha", "Venta", "Documento", "Cajero/a", "Total", "Estado"],
      customer.sales.map((sale) => [formatDate(sale.created_at), `#${sale.id}`, sale.document_type === "factura" ? "Factura" : "Boleta", sale.cashier, money(sale.total_clp), sale.status === "voided" ? "Anulada" : "Completada"]),
      "Sin ventas asociadas.");
    box.hidden = false;
    box.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    showStatus("#customers-status", error.message, true);
  }
}
$("#customers-query").addEventListener("input", () => {
  clearTimeout(customersTimer);
  customersTimer = setTimeout(loadCustomers, 250);
});
$("#customers-inactive").addEventListener("change", loadCustomers);

// ---------- 5. Devolución parcial ----------
let returnSaleId = null;
let returnState = null;
let returnRequestId = null;
function returnLineAmount(item, quantity) {
  // Mismo cálculo que el servidor (extras.js → returnAmount): proporcional y con redondeo acumulado.
  const cumulative = (units) => Math.floor((item.line_total_clp * units) / item.quantity + 0.5);
  return cumulative(item.returned + quantity) - cumulative(item.returned);
}
function updateReturnTotal() {
  let total = 0;
  let units = 0;
  for (const input of document.querySelectorAll("#return-items input")) {
    const item = returnState.items.find((row) => row.product_id === input.dataset.productId);
    const quantity = Math.max(0, Math.min(item.returnable, Number.parseInt(input.value, 10) || 0));
    const amount = quantity ? returnLineAmount(item, quantity) : 0;
    input.closest("tr").querySelector(".return-amount").textContent = money(amount);
    total += amount;
    units += quantity;
  }
  $("#return-total").textContent = money(total);
  $("#return-submit").disabled = units === 0;
}
async function openReturnDialog(saleId) {
  try {
    returnState = await api(`/api/sales/${encodeURIComponent(saleId)}/returns`);
  } catch (error) {
    showStatus("#checkout-status", error.message, true);
    return;
  }
  returnSaleId = saleId;
  returnRequestId = null;
  $("#return-title").textContent = `Devolver productos · venta #${saleId}`;
  const rows = returnState.items.map((item) => {
    const tr = node("tr");
    const input = node("input");
    input.type = "number";
    input.min = "0";
    input.max = String(item.returnable);
    input.step = "1";
    input.value = "0";
    input.disabled = item.returnable === 0;
    input.dataset.productId = item.product_id;
    input.setAttribute("aria-label", `Unidades a devolver de ${item.product_name}`);
    input.addEventListener("input", () => { returnRequestId = null; updateReturnTotal(); });
    const cell = node("td", "numeric");
    cell.append(input);
    tr.append(node("td", "", item.product_name), node("td", "numeric", String(item.quantity)), node("td", "numeric", String(item.returned)), cell, node("td", "numeric return-amount", "$0"));
    return tr;
  });
  $("#return-items").replaceChildren(...rows);
  const previous = $("#return-previous");
  previous.replaceChildren();
  if (returnState.returns.length) {
    reportSection(previous, "Devoluciones anteriores", ["Fecha", "Monto", "Medio", "Motivo", "Registró"],
      returnState.returns.map((row) => [formatDate(row.created_at), money(row.total_clp), row.refund_medium, row.reason, row.created_by]), "");
  }
  $("#return-reason").value = "";
  $("#return-medium").value = "efectivo";
  $("#return-admin-username").value = "";
  $("#return-admin-password").value = "";
  $("#return-authorization").hidden = currentUser?.role === "admin";
  showStatus("#return-status", returnState.sale.status !== "completed" ? "La venta está anulada: no admite devoluciones." : "", returnState.sale.status !== "completed");
  updateReturnTotal();
  $("#return-dialog").showModal();
}
$("#close-return").addEventListener("click", () => $("#return-dialog").close());
$("#return-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const items = [...document.querySelectorAll("#return-items input")]
    .map((input) => ({ product_id: input.dataset.productId, quantity: Number.parseInt(input.value, 10) || 0 }))
    .filter((item) => item.quantity > 0);
  if (!items.length) return;
  if (!window.confirm(`¿Registrar la devolución por ${$("#return-total").textContent}? Las unidades vuelven al stock.`)) return;
  returnRequestId ||= crypto.randomUUID();
  const button = $("#return-submit");
  button.disabled = true;
  try {
    const result = await api(`/api/sales/${encodeURIComponent(returnSaleId)}/returns`, {
      method: "POST",
      body: JSON.stringify({
        request_id: returnRequestId, items, motivo: $("#return-reason").value, medio_reembolso: $("#return-medium").value,
        admin_usuario: $("#return-admin-username").value, admin_password: $("#return-admin-password").value,
      }),
    });
    returnRequestId = null;
    $("#return-dialog").close();
    const last = result.returns[result.returns.length - 1];
    showStatus("#checkout-status", `Devolución registrada: reembolsar ${money(last?.total_clp ?? 0)} en ${last?.refund_medium ?? "efectivo"}.`);
    await loadHistory();
  } catch (error) {
    showStatus("#return-status", error.message, true);
    button.disabled = false;
  }
});

// ---------- 6. Sugerencia de reposición ----------
async function loadRestock() {
  if (currentUser?.role !== "admin") return;
  showStatus("#restock-status", "Calculando…");
  try {
    const data = await api(`/api/restock?dias=${$("#restock-days").value}`);
    const content = $("#restock-content");
    content.replaceChildren();
    if (!data.groups.length) {
      const empty = node("div", "empty-state");
      empty.append(node("strong", "", "No hay productos bajo el mínimo"), node("p", "muted", "Cuando un producto llegue a su stock mínimo aparecerá aquí, agrupado por proveedor."));
      content.append(empty);
    }
    for (const group of data.groups) {
      const costNote = group.missing_cost ? ` · ${group.missing_cost} sin costo` : "";
      reportSection(content, `${group.supplier} — ${group.products.length} producto(s), ${group.units} unidades, costo estimado ${money(group.estimated_cost)}${costNote}`,
        ["SKU", "Producto", "Stock", "Mínimo", `Vendidos (${data.dias_ventas} d)`, "Pedir", "Costo estimado"],
        group.products.map((p) => [p.sku || p.barcode || "—", p.name, p.stock, p.minimum_stock, p.sold_recently, p.suggested, p.estimated_cost == null ? "sin costo" : money(p.estimated_cost)]), "");
    }
    showStatus("#restock-status", data.total_products ? `${data.total_products} producto(s) para reponer.` : "");
  } catch (error) {
    showStatus("#restock-status", error.message, true);
  }
}
$("#restock-refresh").addEventListener("click", loadRestock);
$("#restock-days").addEventListener("change", loadRestock);
$("#restock-export").addEventListener("click", () => downloadReportCsv(`/api/restock/export.xlsx?dias=${$("#restock-days").value}`, "#restock-status"));

// ---------- 7. Etiquetas de precio con código de barras (Code 128-B, generado en el navegador) ----------
const CODE128 = ["212222", "222122", "222221", "121223", "121322", "131222", "122213", "122312", "132212", "221213", "221312", "231212", "112232", "122132", "122231", "113222", "123122", "123221", "223211", "221132", "221231", "213212", "223112", "312131", "311222", "321122", "321221", "312212", "322112", "322211", "212123", "212321", "232121", "111323", "131123", "131321", "112313", "132113", "132311", "211313", "231113", "231311", "112133", "112331", "132131", "113123", "113321", "133121", "313121", "211331", "231131", "213113", "213311", "213131", "311123", "311321", "331121", "312113", "312311", "332111", "314111", "221411", "431111", "111224", "111422", "121124", "121421", "141122", "141221", "112214", "112412", "122114", "122411", "142112", "142211", "241211", "221114", "413111", "241112", "134111", "111242", "121142", "121241", "114212", "124112", "124211", "411212", "421112", "421211", "212141", "214121", "412121", "111143", "111341", "131141", "114113", "114311", "411113", "411311", "113141", "114131", "311141", "411131", "211412", "211214", "211232", "2331112"];
function code128Svg(value) {
  const textValue = [...String(value)].filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) <= 126).join("").slice(0, 40);
  if (!textValue) return "";
  const codes = [104, ...[...textValue].map((ch) => ch.charCodeAt(0) - 32)];
  const checksum = codes.reduce((sum, code, index) => sum + code * (index || 1), 0) % 103;
  codes.push(checksum, 106);
  let x = 10; // zona silenciosa
  const bars = [];
  for (const code of codes) {
    [...CODE128[code]].forEach((width, index) => {
      if (index % 2 === 0) bars.push(`<rect x="${x}" y="0" width="${width}" height="50"/>`);
      x += Number(width);
    });
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${x + 10} 50" preserveAspectRatio="none" class="barcode">${bars.join("")}</svg>`;
}
const labelQueue = new Map();
let labelsTimer = null;
function renderLabelQueue() {
  const rows = [...labelQueue.values()].map((entry) => {
    const tr = node("tr");
    const copies = node("input");
    copies.type = "number";
    copies.min = "1";
    copies.max = "200";
    copies.value = String(entry.copies);
    copies.addEventListener("input", () => { entry.copies = Math.max(1, Math.min(200, Number.parseInt(copies.value, 10) || 1)); });
    const copiesCell = node("td", "numeric");
    copiesCell.append(copies);
    const remove = node("button", "text-button", "Quitar");
    remove.type = "button";
    remove.addEventListener("click", () => { labelQueue.delete(entry.product.id); renderLabelQueue(); });
    const actions = node("td");
    actions.append(remove);
    tr.append(node("td", "", entry.product.name), node("td", "", entry.product.barcode || entry.product.sku || "—"),
      node("td", "numeric", money(entry.product.sale_price_clp ?? entry.product.price_clp)), copiesCell, actions);
    return tr;
  });
  if (!rows.length) {
    const tr = node("tr");
    const td = node("td", "muted", "Agrega productos desde la búsqueda.");
    td.colSpan = 5;
    tr.append(td);
    rows.push(tr);
  }
  $("#labels-queue").replaceChildren(...rows);
  $("#labels-print").disabled = labelQueue.size === 0;
}
async function searchLabelProducts(query) {
  const list = $("#labels-results");
  list.replaceChildren();
  if (query.trim().length < 2) return;
  try {
    const { results } = await api(`/api/products?q=${encodeURIComponent(query.trim())}`);
    for (const product of results.slice(0, 20)) {
      const row = node("li", "product-row");
      const info = node("div");
      info.append(node("strong", "", product.name), node("small", "", `${product.barcode || product.sku || "Sin código"} · ${money(product.sale_price_clp ?? product.price_clp)}`));
      const add = node("button", "button button-secondary", labelQueue.has(product.id) ? "Agregada" : "Agregar");
      add.type = "button";
      add.disabled = !(product.barcode || product.sku);
      add.title = add.disabled ? "El producto no tiene código de barras ni SKU" : "";
      add.addEventListener("click", () => {
        const entry = labelQueue.get(product.id);
        if (entry) entry.copies += 1;
        else labelQueue.set(product.id, { product, copies: 1 });
        add.textContent = "Agregada";
        renderLabelQueue();
      });
      row.append(info, add);
      list.append(row);
    }
    if (!results.length) list.append(node("li", "muted", "No se encontraron productos."));
  } catch (error) {
    list.append(node("li", "error", error.message));
  }
}
function printLabels() {
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const small = $("#labels-size").value === "small";
  const labels = [];
  for (const { product, copies } of labelQueue.values()) {
    const code = product.barcode || product.sku;
    const label = `<div class="label"><div class="name">${esc(product.name)}</div><div class="price">${esc(money(product.sale_price_clp ?? product.price_clp))}</div>${code128Svg(code)}<div class="code">${esc(code)}</div></div>`;
    for (let i = 0; i < copies; i += 1) labels.push(label);
  }
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Etiquetas de precio</title><style>
    @page { size: A4; margin: 8mm; }
    body { margin: 0; font-family: Arial, Helvetica, sans-serif; }
    .sheet { display: grid; grid-template-columns: repeat(${small ? 4 : 3}, 1fr); gap: 3mm; }
    .label { border: 1px dashed #999; padding: 2.5mm 3mm; height: ${small ? 30 : 36}mm; box-sizing: border-box; display: flex; flex-direction: column; break-inside: avoid; }
    .name { font-size: ${small ? 8 : 9.5}pt; font-weight: bold; line-height: 1.15; max-height: 2.3em; overflow: hidden; }
    .price { font-size: ${small ? 15 : 19}pt; font-weight: bold; margin: 1mm 0; }
    .barcode { width: 100%; height: ${small ? 9 : 11}mm; fill: #000; margin-top: auto; }
    .code { font-size: 7pt; text-align: center; letter-spacing: .05em; }
  </style></head><body><div class="sheet">${labels.join("")}</div><script>window.onload = () => { window.print(); };<\/script></body></html>`;
  const win = window.open("", "_blank");
  if (!win) {
    showStatus("#labels-status", "El navegador bloqueó la ventana de impresión. Permite ventanas emergentes para este sitio.", true);
    return;
  }
  win.document.write(html);
  win.document.close();
  showStatus("#labels-status", `${labels.length} etiqueta(s) enviadas a imprimir.`);
}
$("#labels-query").addEventListener("input", (event) => {
  const query = event.currentTarget.value;
  clearTimeout(labelsTimer);
  labelsTimer = setTimeout(() => searchLabelProducts(query), 250);
});
$("#labels-print").addEventListener("click", printLabels);
renderLabelQueue();

// ---------- 8. Fotos de producto ----------
function productPhotoButton(product) {
  const wrapper = node("span", "photo-actions");
  const input = node("input");
  input.type = "file";
  input.accept = "image/jpeg,image/png,image/webp";
  input.hidden = true;
  const upload = node("button", "button button-quiet", product.image_key ? "Cambiar foto" : "Foto");
  upload.type = "button";
  upload.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) { showStatus("#product-status", "La foto no puede pesar más de 2 MB.", true); return; }
    const form = new FormData();
    form.append("imagen", file);
    upload.disabled = true;
    try {
      await api(`/api/products/${encodeURIComponent(product.id)}/image`, { method: "PUT", body: form });
      showStatus("#product-status", `Foto de «${product.name}» guardada.`);
      await loadInventory();
    } catch (error) {
      showStatus("#product-status", error.message, true);
    } finally {
      upload.disabled = false;
    }
  });
  wrapper.append(upload, input);
  if (product.image_key) {
    const remove = node("button", "button button-quiet", "Quitar foto");
    remove.type = "button";
    remove.addEventListener("click", async () => {
      if (!window.confirm(`¿Quitar la foto de ${product.name}?`)) return;
      try {
        await api(`/api/products/${encodeURIComponent(product.id)}/image`, { method: "DELETE" });
        await loadInventory();
      } catch (error) {
        showStatus("#product-status", error.message, true);
      }
    });
    wrapper.append(remove);
  }
  return wrapper;
}
