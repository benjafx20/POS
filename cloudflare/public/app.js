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
let displayUpdateQueue = Promise.resolve();
let DISPLAY_TIMEOUT_MS = 4000;   // la pantalla del cliente nunca debe retrasar la caja
let tutorialStepIndex = 0;
const completedTutorials = new Set();

function selectAppSection(section) {
  const isAdmin = currentUser?.role === "admin";
  const adminSections = new Set(["catalogo", "productos", "inventario", "descuentos", "personal", "reportes"]);
  const activeSection = section === "caja" || (isAdmin && adminSections.has(section)) ? section : "caja";

  for (const panel of document.querySelectorAll("[data-app-panel]")) {
    panel.hidden = panel.dataset.appPanel !== activeSection;
  }
  for (const button of document.querySelectorAll("[data-app-section]")) {
    const active = button.dataset.appSection === activeSection;
    button.setAttribute("aria-pressed", String(active));
    button.classList.toggle("active", active);
  }
  $("#inventory-admin").hidden = !isAdmin || activeSection === "caja";
}

function selectReportSection(section) {
  const reportSections = new Set(["ventas", "inventario", "cierre", "auditoria"]);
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
      description: "En Caja, escribe al menos dos caracteres de nombre, SKU o código y pulsa Agregar en el resultado. Si vienes del cotizador, abre Importar ticket del analizador y pega su código.",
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
        ? "Usa las secciones de arriba para mantener el catálogo y revisar la actividad."
        : "Las opciones disponibles dependen del tipo de cuenta con que inicies sesión.",
    points: role === "cashier"
      ? [
        "Caja: busca productos, importa tickets del cotizador y registra ventas.",
        "Si necesitas un cambio de catálogo, stock o reportes, pídeselo a administración.",
      ]
      : [
        "Caja: registra ventas e importa tickets del cotizador.",
        "Catálogo y Productos: mantiene y busca los productos.",
        "Inventario: carga stock; Reportes incluye ventas, cierres y auditoría.",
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
  $("#staff-name").textContent = user ? `${user.display_name} · ${user.role}` : "";
  $("#app-navigation").hidden = user?.role !== "admin";
  for (const button of document.querySelectorAll("[data-admin-only]")) {
    button.hidden = user?.role !== "admin";
  }
  selectAppSection("caja");
  selectReportSection("ventas");
  if (user) {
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

function formatProduct(product) {
  const row = node("li", "product-row");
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
    event.currentTarget.reset();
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
  actions.append(edit, stockHistory, priceHistory);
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

async function checkout() {
  const button = $("#checkout");
  button.disabled = true;
  showStatus("#checkout-status", "Validando precios y stock actual…");
  requestId ||= crypto.randomUUID();
  try {
    const quote = await refreshQuote();
    if (!quote) return;
    const sale = await api("/api/sales", {
      method: "POST",
      body: JSON.stringify({
        request_id: requestId,
        ticket_code: activeTicket,
        ticket_adjusted: activeTicketNeedsConfirmation && $("#ticket-edit-confirmed").checked,
        items: [...cart.values()].map(({ id, quantity }) => ({ product_id: id, quantity })),
        ...discountRequest(),
        pagos: collectPayments(),
      }),
    });
    clearCart(false);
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
  const body = {
    username: $("#staff-username").value.trim(),
    display_name: $("#staff-display-name").value.trim(),
    role: $("#staff-role").value,
    password: $("#staff-password").value,
    confirm_password: $("#staff-confirm-password").value,
  };
  try {
    await api("/api/staff", { method: "POST", body: JSON.stringify(body) });
    event.currentTarget.reset();
    showStatus("#staff-status", "Cuenta creada.");
    await loadStaff();
  } catch (error) {
    showStatus("#staff-status", error.message, true);
  }
});

$("#own-password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/api/auth/password", {
      method: "POST",
      body: JSON.stringify({
        current_password: $("#own-current-password").value,
        password: $("#own-new-password").value,
        confirm_password: $("#own-confirm-password").value,
      }),
    });
    event.currentTarget.reset();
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
    showStatus(statusSelector, "Archivo CSV descargado.");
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
$("#cash-close-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  showStatus("#cash-close-status", "Calculando y registrando cierre…");
  try {
    const closure = await api("/api/reports/close", {
      method: "POST",
      body: JSON.stringify({ dia: $("#cash-close-day").value }),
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

$("#product-query").addEventListener("input", (event) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => searchProducts(event.target.value), 180);
});
$("#writeoff-product-query").addEventListener("input", (event) => {
  clearTimeout(writeoffSearchTimer);
  writeoffSearchTimer = setTimeout(() => searchWriteoffProducts(event.currentTarget.value), 180);
});
$("#writeoff-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const product = $("#writeoff-product").selectedOptions[0];
  if (!product?.value) return showStatus("#writeoff-status", "Selecciona un producto activo.", true);
  if (!window.confirm("¿Confirmas descontar esta cantidad del stock y registrar la merma?")) return;
  writeoffRequestId ||= crypto.randomUUID();
  const button = event.currentTarget.querySelector('button[type="submit"]');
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
    event.currentTarget.reset();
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

if (sessionStorage.getItem("pos-token")) {
  // La pantalla del cliente exige sesión: se abre sin «noopener» para que herede la sesión (sessionStorage) y, si ya estaba abierta, se le envía el token vigente.
document.querySelector("#open-customer-screen")?.addEventListener("click", (event) => {
  event.preventDefault();
  const token = sessionStorage.getItem("pos-token");
  const opened = window.open("/customer-screen.html", "pos-pantalla-cliente");
  if (opened && token) setTimeout(() => opened.postMessage({ type: "pos-token", token }, location.origin), 800);
});

api("/api/auth/me").then(({ user }) => setSession(user)).catch(() => {
    sessionStorage.removeItem("pos-token");
    setSession(null);
  });
}
