import { normalizeDocument } from "./documents.js";
import { handleCatalogRoute } from "./catalog.js";
import { handleDiscountRoute } from "./discounts.js";
import { calculateSaleQuote, resolvePayments } from "./pricing.js";
import { derivePassword, equalHex, PBKDF2_ITERATIONS } from "./passwords.js";
import { handleAuditRoute, recordAudit } from "./audit.js";
import { handleStaffRoute } from "./staff.js";
import { santiagoDateKey, santiagoMidnightUtc, santiagoDayRange } from "./local-time.js";
import { handleReportsRoute } from "./reports.js";
import { handlePriceAdjustmentRoute } from "./price-adjustments.js";
import { handleDisplayRoute, DisplayRoom, displayTokenFromProtocols } from "./display.js";
import { handlePromotionRoute, mediaRoute } from "./promotions.js";
import { handleExtrasRoute, resolveSaleCustomer } from "./extras.js";

const SESSION_TTL_SECONDS = 8 * 60 * 60;
const MAX_TICKET_LINES = 100;
const MAX_QUANTITY = 9999;
const LOGIN_ATTEMPT_LIMIT = 5;
const LOGIN_ATTEMPT_WINDOW_SECONDS = 15 * 60;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });

const fail = (status, detail) => json({ detalle: detail }, status);
const nowSeconds = () => Math.floor(Date.now() / 1000);
const toHex = (bytes) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
async function sha256(value) {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function isValidCode(code) {
  return typeof code === "string" && code.length > 0 && code.length <= 160 && !/[\u0000-\u001f]/.test(code);
}

function integrationTokenMatches(request, env) {
  const expected = env.ANALYZER_API_TOKEN;
  if (!expected) return null;
  const actual = request.headers.get("authorization") ?? "";
  const candidate = `Bearer ${expected}`;
  if (actual.length !== candidate.length) return false;
  let difference = 0;
  for (let index = 0; index < actual.length; index += 1) difference |= actual.charCodeAt(index) ^ candidate.charCodeAt(index);
  return difference === 0;
}

async function integrationStock(request, env) {
  const authorized = integrationTokenMatches(request, env);
  if (authorized === null) return fail(503, "La consulta de stock del POS no está configurada.");
  if (!authorized) return fail(401, "No autorizado.");
  const body = await parseJson(request);
  if (!body || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > 100) {
    return fail(400, "La consulta requiere entre 1 y 100 productos.");
  }
  const results = [];
  for (const [index, item] of body.items.entries()) {
    const sku = typeof item?.sku === "string" ? item.sku.trim() : "";
    const barcode = typeof item?.barcode === "string" ? item.barcode.trim() : "";
    if ((!sku && !barcode) || sku.length > 100 || barcode.length > 100) {
      return fail(400, `El producto ${index + 1} requiere un SKU o código de barras válido.`);
    }
    const bySku = sku
      ? await env.DB.prepare("SELECT id, sku, barcode, name, stock, price_clp, active FROM products WHERE sku = ?").bind(sku).first()
      : null;
    const byBarcode = barcode
      ? await env.DB.prepare("SELECT id, sku, barcode, name, stock, price_clp, active FROM products WHERE barcode = ?").bind(barcode).first()
      : null;
    if (bySku && byBarcode && bySku.id !== byBarcode.id) {
      results.push({ index, found: false, reason: "identifiers_conflict", sku, barcode });
      continue;
    }
    const product = bySku || byBarcode;
    results.push(product
      ? {
          index,
          found: true,
          active: Boolean(product.active),
          sku: product.sku,
          barcode: product.barcode,
          name: product.name,
          stock: product.stock,
          price_clp: product.price_clp,
        }
      : { index, found: false, reason: "not_found", sku: sku || null, barcode: barcode || null });
  }
  return json({ results });
}

export function normalizeAnalyzerTicket(ticket, requestedCode) {
  if (!ticket || typeof ticket !== "object" || ticket.numero_ticket !== requestedCode || ticket.estado !== "PENDIENTE") {
    throw new Error("El ticket no está pendiente o su respuesta es inválida.");
  }
  if (!Array.isArray(ticket.items) || ticket.items.length === 0 || ticket.items.length > MAX_TICKET_LINES) {
    throw new Error("El ticket no contiene líneas válidas.");
  }
  return ticket.items.map((item) => {
    const quantity = item?.cantidad;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new Error("El ticket contiene una cantidad inválida.");
    }
    const sku = String(item?.sku ?? "").trim();
    const barcode = String(item?.codigo_barras ?? "").trim();
    if (!sku && !barcode) throw new Error("El ticket contiene un producto sin SKU ni código de barras.");
    return { sku, barcode, quantity };
  });
}

export function normalizeCart(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_TICKET_LINES) {
    throw new Error("El carrito no contiene líneas válidas.");
  }
  const quantities = new Map();
  for (const item of items) {
    const productId = String(item?.product_id ?? "").trim();
    const quantity = item?.quantity;
    if (!productId || productId.length > 100 || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
      throw new Error("El carrito contiene una línea inválida.");
    }
    const combined = (quantities.get(productId) ?? 0) + quantity;
    if (combined > MAX_QUANTITY) throw new Error("La cantidad solicitada supera el límite permitido.");
    quantities.set(productId, combined);
  }
  return [...quantities].map(([product_id, quantity]) => ({ product_id, quantity }));
}

export function cartMatchesTicket(cart, imported) {
  if (cart.length !== imported.length) return false;
  const left = new Map(cart.map(({ product_id, quantity }) => [product_id, quantity]));
  return imported.every(({ product_id, quantity }) => left.get(product_id) === quantity);
}

function fetchAnalyzer(env, url, options) {
  return env.ANALYZER?.fetch ? env.ANALYZER.fetch(url, options) : fetch(url, options);
}

async function getTicket(code, env) {
  if (!isValidCode(code)) throw Object.assign(new Error("Código de ticket inválido."), { status: 400 });
  if (!env.ANALYZER_API_URL || !env.ANALYZER_API_TOKEN) {
    throw Object.assign(new Error("La conexión con el analizador no está configurada."), { status: 503 });
  }
  let base;
  try {
    base = new URL(env.ANALYZER_API_URL);
  } catch {
    throw Object.assign(new Error("La URL del analizador no es válida."), { status: 503 });
  }
  if (!["https:", "http:"].includes(base.protocol) || base.username || base.password) {
    throw Object.assign(new Error("La URL del analizador no es válida."), { status: 503 });
  }
  base.pathname = `${base.pathname.replace(/\/+$/, "")}/api/integracion/ordenes/${encodeURIComponent(code)}/`;
  base.search = "";
  base.hash = "";
  let response;
  try {
    response = await fetchAnalyzer(env, base, {
      headers: { Accept: "application/json", Authorization: `Bearer ${env.ANALYZER_API_TOKEN}` },
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw Object.assign(new Error("No se pudo conectar con el analizador."), { status: 503 });
  }
  const text = await response.text();
  if (text.length > 1_000_000) throw Object.assign(new Error("La respuesta del analizador es demasiado grande."), { status: 503 });
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("El analizador devolvió una respuesta inválida."), { status: 503 });
  }
  if (!response.ok) {
    const status = [400, 404, 409].includes(response.status) ? response.status : 503;
    throw Object.assign(new Error(data?.detalle || "No se pudo consultar el ticket en el analizador."), { status });
  }
  return { data, lines: normalizeAnalyzerTicket(data, code) };
}

async function resolveTicket(db, code, env) {
  const { data, lines } = await getTicket(code, env);
  const quantities = new Map();
  const issues = [];
  for (const line of lines) {
    const bySku = line.sku
      ? await db.prepare("SELECT id, sku, barcode, name, price_clp, stock, active FROM products WHERE sku = ?").bind(line.sku).first()
      : null;
    const byBarcode = line.barcode
      ? await db.prepare("SELECT id, sku, barcode, name, price_clp, stock, active FROM products WHERE barcode = ?").bind(line.barcode).first()
      : null;
    if (bySku && byBarcode && bySku.id !== byBarcode.id) {
      issues.push({ sku: line.sku, codigo_barras: line.barcode, cantidad: line.quantity, detalle: "El SKU y el código de barras apuntan a productos distintos." });
      continue;
    }
    const product = bySku || byBarcode;
    if (!product || !product.active) {
      issues.push({ sku: line.sku, codigo_barras: line.barcode, cantidad: line.quantity, detalle: product ? "El producto está inactivo en el POS." : "No existe coincidencia exacta en el inventario del POS." });
      continue;
    }
    quantities.set(product.id, (quantities.get(product.id) ?? 0) + line.quantity);
  }
  const items = [];
  for (const [productId, quantity] of quantities) {
    const product = await db.prepare("SELECT id, sku, name, price_clp, stock, active FROM products WHERE id = ?").bind(productId).first();
    if (!product || !product.active) {
      issues.push({ cantidad: quantity, detalle: "El producto dejó de estar disponible en el POS." });
      continue;
    }
    if (quantity > product.stock) {
      issues.push({ sku: product.sku ?? "", cantidad: quantity, detalle: `Stock actual insuficiente: hay ${product.stock}.` });
    }
    items.push({ product_id: product.id, quantity, sku: product.sku, name: product.name, price_clp: product.price_clp, stock: product.stock });
  }
  return {
    numero_ticket: code,
    total_cotizado: data.total_cotizado ?? null,
    items,
    incidencias: issues,
    requested_items: lines,
  };
}

async function authenticate(request, env) {
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{32,})$/)?.[1];
  if (!token) return null;
  const tokenHash = await sha256(token);
  return env.DB.prepare(
    "SELECT staff.id, staff.username, staff.display_name, staff.role FROM sessions JOIN staff ON staff.id = sessions.staff_id WHERE sessions.token_hash = ? AND sessions.expires_at > ? AND staff.active = 1",
  ).bind(tokenHash, nowSeconds()).first();
}

async function parseJson(request) {
  try {
    return await request.json();
  } catch {
    throw Object.assign(new Error("El cuerpo JSON no es válido."), { status: 400 });
  }
}

async function login(request, env) {
  const body = await parseJson(request);
  const username = String(body?.username ?? "").trim();
  const password = body?.password;
  if (!username || username.length > 100 || typeof password !== "string" || password.length > 1024) return fail(400, "Credenciales inválidas.");
  const attemptKey = await sha256(`${username.toLowerCase()}\n${request.headers.get("cf-connecting-ip") || "unknown"}`);
  const now = nowSeconds();
  await env.DB.prepare("DELETE FROM login_attempts WHERE window_started_at <= ?")
    .bind(now - LOGIN_ATTEMPT_WINDOW_SECONDS).run();
  const attempts = await env.DB.prepare(`
    INSERT INTO login_attempts (attempt_key, attempts, window_started_at) VALUES (?, 1, ?)
    ON CONFLICT(attempt_key) DO UPDATE SET attempts = login_attempts.attempts + 1
    RETURNING attempts
  `).bind(attemptKey, now).first();
  if (attempts?.attempts > LOGIN_ATTEMPT_LIMIT) {
    return fail(429, "Demasiados intentos. Espera 15 minutos antes de volver a intentarlo.");
  }
  const user = await env.DB.prepare(
    "SELECT id, username, display_name, role, password_salt, password_hash FROM staff WHERE username = ? COLLATE NOCASE AND active = 1",
  ).bind(username).first();
  if (!user || !equalHex(await derivePassword(password, user.password_salt), user.password_hash)) {
    return fail(401, "Usuario o contraseña incorrectos.");
  }
  await env.DB.prepare("DELETE FROM login_attempts WHERE attempt_key = ?").bind(attemptKey).run();
  const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...tokenBytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const expiresAt = nowSeconds() + SESSION_TTL_SECONDS;
  await env.DB.prepare("INSERT INTO sessions (token_hash, staff_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), user.id, expiresAt).run();
  await recordAudit(env.DB, request, user, "login", user.id, {});
  return json({ token, expires_at: expiresAt, user: { id: user.id, username: user.username, display_name: user.display_name, role: user.role } });
}

async function notifyAnalyzer(sale, env) {
  if (!sale.ticket_code) return "not_applicable";
  if (!env.ANALYZER_API_URL || !env.ANALYZER_API_TOKEN) return "pending";
  let url;
  try {
    url = new URL(env.ANALYZER_API_URL);
  } catch {
    return "pending";
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/integracion/ordenes/${encodeURIComponent(sale.ticket_code)}/vendida/`;
  url.search = "";
  url.hash = "";
  try {
    const response = await fetchAnalyzer(env, url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${env.ANALYZER_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ venta_id: sale.id }),
      signal: AbortSignal.timeout(8_000),
    });
    const data = await response.json();
    if (response.ok && data?.estado === "PAGADA" && String(data?.venta_id) === String(sale.id)) return "confirmed";
  } catch {
    return "pending";
  }
  return "pending";
}

async function loadSale(db, id) {
  const sale = await db.prepare(
    "SELECT sales.id, sales.cashier_id, sales.ticket_code, sales.subtotal_clp, sales.discount_clp, sales.iva_clp, sales.total_clp, sales.discount_general_rule_id, sales.discount_general_name, sales.change_clp, sales.notification_state, sales.status, sales.void_reason, sales.voided_at, sales.voided_by, sales.void_authorized_by, sales.created_at, sales.document_type, sales.receiver_rut, sales.receiver_business_name, sales.receiver_activity, sales.receiver_address, sales.customer_id, customers.name AS customer_name, customers.rut AS customer_rut, staff.display_name AS cashier, void_actor.display_name AS voided_by_name, void_authorizer.display_name AS void_authorized_by_name, (SELECT COALESCE(SUM(total_clp), 0) FROM sale_returns WHERE sale_id = sales.id) AS returned_clp FROM sales JOIN staff ON staff.id = sales.cashier_id LEFT JOIN customers ON customers.id = sales.customer_id LEFT JOIN staff AS void_actor ON void_actor.id = sales.voided_by LEFT JOIN staff AS void_authorizer ON void_authorizer.id = sales.void_authorized_by WHERE sales.id = ?",
  ).bind(id).first();
  if (!sale) return null;
  const { results: items } = await db.prepare(
    "SELECT product_id, product_name, sku, quantity, unit_price_clp, subtotal_clp, discount_clp, discount_percentage_bp, discount_name, discount_omitted, line_total_clp FROM sale_items WHERE sale_id = ? ORDER BY product_name COLLATE NOCASE",
  ).bind(id).all();
  const { results: payments } = await db.prepare(
    "SELECT medium, amount_clp, amount_received_clp, card_type, authorization_code FROM sale_payments WHERE sale_id = ? ORDER BY id",
  ).bind(id).all();
  return { ...sale, items: items ?? [], payments: payments ?? [] };
}

async function loadVisibleSale(db, id, staff) {
  const sale = await loadSale(db, id);
  if (!sale || staff.role === "admin") return sale;
  const { start, end } = santiagoDayRange();
  return sale.cashier_id === staff.id && sale.created_at >= start && sale.created_at < end ? sale : null;
}

async function loadCartProducts(db, cart) {
  const products = [];
  for (const item of cart) {
    const product = await db.prepare(
      "SELECT id, sku, name, price_clp, stock, active, category_id, brand_id, version FROM products WHERE id = ?",
    ).bind(item.product_id).first();
    if (!product || !product.active) throw Object.assign(new Error("Un producto ya no está disponible en el inventario del POS."), { status: 409 });
    if (product.stock < item.quantity) throw Object.assign(new Error("El stock actual no alcanza para completar la venta."), { status: 409 });
    products.push(product);
  }
  return products;
}

async function loadDiscountRules(db) {
  const { results } = await db.prepare(
    "SELECT state.revision, discount_rules.id, discount_rules.name, discount_rules.percentage_bp, discount_rules.scope, discount_rules.category_id, discount_rules.brand_id, discount_rules.active FROM discount_rule_state AS state LEFT JOIN discount_rules ON discount_rules.active = 1 WHERE state.id = 1 ORDER BY discount_rules.percentage_bp DESC, discount_rules.id",
  ).all();
  return {
    revision: results?.[0]?.revision ?? 0,
    rules: (results ?? []).filter((rule) => rule.id != null),
  };
}

function discountInput(body) {
  return {
    percentage: body?.descuento_pct,
    amount: body?.descuento_monto,
    general_rule_id: body?.descuento_general_id,
    excluded_product_ids: body?.sin_descuento_ids ?? [],
  };
}

async function quoteCart(db, cart, body, staff) {
  const [products, discountState] = await Promise.all([
    loadCartProducts(db, cart),
    loadDiscountRules(db),
  ]);
  const result = calculateSaleQuote({
    cart,
    products,
    discountRules: discountState.rules,
    discounts: discountInput(body),
    isAdmin: staff.role === "admin",
  });
  result.discount_rule_revision = discountState.revision;
  return result;
}

async function quote(request, env, staff) {
  const body = await parseJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "La cotización no es válida.");
  let cart;
  try {
    cart = normalizeCart(body.items);
  } catch (error) {
    return fail(400, error.message);
  }
  try {
    const result = await quoteCart(env.DB, cart, body, staff);
    delete result.discount_rule_revision;
    return json(result);
  } catch (error) {
    return fail(error.status || 400, error.message);
  }
}

async function findExistingSale(db, requestKey, ticketCode) {
  if (requestKey) {
    const sale = await db.prepare("SELECT id, request_key, ticket_code FROM sales WHERE request_key = ?").bind(requestKey).first();
    if (sale) return { sale, byRequest: true };
  }
  if (ticketCode) {
    const sale = await db.prepare("SELECT id, request_key, ticket_code FROM sales WHERE ticket_code = ?").bind(ticketCode).first();
    if (sale) return { sale, byRequest: false };
  }
  return null;
}

async function checkout(request, env, staff) {
  const body = await parseJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "La solicitud de cobro no es válida.");
  const requestKey = String(body?.request_id ?? "").trim();
  const ticketCode = body?.ticket_code == null || body.ticket_code === "" ? null : String(body.ticket_code).trim().toUpperCase();
  if (!requestKey || requestKey.length > 100 || (ticketCode && !isValidCode(ticketCode))) return fail(400, "Falta un identificador de venta o el código de ticket no es válido.");
  let cart;
  try {
    cart = normalizeCart(body.items);
  } catch (error) {
    return fail(400, error.message);
  }
  const prior = await findExistingSale(env.DB, requestKey, ticketCode);
  if (prior) {
    if (!prior.byRequest || prior.sale.ticket_code !== ticketCode) return fail(409, "El ticket ya está asociado a otra venta.");
    const sale = await loadVisibleSale(env.DB, prior.sale.id, staff);
    if (!sale) return fail(409, "El identificador de solicitud ya fue utilizado.");
    if (sale.notification_state === "pending") {
      const state = await notifyAnalyzer(sale, env);
      if (state === "confirmed") await env.DB.prepare("UPDATE sales SET notification_state = 'confirmed' WHERE id = ?").bind(sale.id).run();
      sale.notification_state = state;
    }
    return json({ ...sale, idempotent: true });
  }

  let ticketAdjustment = null;
  if (ticketCode) {
    let imported;
    try {
      imported = await resolveTicket(env.DB, ticketCode, env);
    } catch (error) {
      return fail(error.status || 409, error.message || "No se pudo validar el ticket.");
    }
    const canonical = imported.items.map(({ product_id, quantity }) => ({ product_id, quantity }));
    if (imported.incidencias.length || !cartMatchesTicket(cart, canonical)) {
      if (body.ticket_adjusted !== true) {
        return fail(400, "Confirma que revisaste los productos y cantidades ajustados del ticket antes de cobrar.");
      }
      ticketAdjustment = imported;
    }
  }

  let saleDocument;
  try {
    saleDocument = normalizeDocument(body.documento);
  } catch (error) {
    return fail(400, error.message);
  }

  let customerId;
  try {
    customerId = await resolveSaleCustomer(env.DB, body.cliente_id);
  } catch (error) {
    return fail(error.status || 400, error.message);
  }

  let saleQuote;
  let resolvedPayments;
  try {
    saleQuote = await quoteCart(env.DB, cart, body, staff);
    resolvedPayments = resolvePayments(saleQuote.total_clp, body.pagos ?? []);
  } catch (error) {
    return fail(error.status || 400, error.message);
  }

  const creationToken = crypto.randomUUID();
  const statements = [
    env.DB.prepare(
      "INSERT OR IGNORE INTO sales (cashier_id, request_key, creation_token, ticket_code, expected_lines, notification_state, subtotal_clp, discount_clp, iva_clp, discount_general_rule_id, discount_general_name, change_clp, document_type, receiver_rut, receiver_business_name, receiver_activity, receiver_address, customer_id) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT revision FROM discount_rule_state WHERE id = 1) = ?",
    ).bind(
      staff.id, requestKey, creationToken, ticketCode, cart.length, ticketCode ? "pending" : "not_applicable",
      saleQuote.subtotal_clp, saleQuote.discount_clp, saleQuote.iva_clp,
      saleQuote.general_discount_rule_id, saleQuote.general_discount_name, resolvedPayments.change_clp,
      saleDocument.document_type, saleDocument.receiver_rut, saleDocument.receiver_business_name,
      saleDocument.receiver_activity, saleDocument.receiver_address, customerId,
      saleQuote.discount_rule_revision,
    ),
    ...saleQuote.items.map((line, index) => {
      const item = cart[index];
      return env.DB.prepare(
        "INSERT INTO sale_items (sale_id, product_id, product_name, sku, quantity, unit_price_clp, subtotal_clp, discount_clp, discount_percentage_bp, discount_name, discount_omitted, line_total_clp) SELECT (SELECT id FROM sales WHERE creation_token = ?), id, name, sku, ?, price_clp, price_clp * ?, ?, ?, ?, ?, price_clp * ? - ? FROM products WHERE id = ? AND active = 1 AND version = ? AND price_clp = ? AND stock >= ?",
      ).bind(
        creationToken, item.quantity, item.quantity, line.discount_clp, line.discount_percentage_bp,
        line.discount_name, line.discount_omitted ? 1 : 0, item.quantity, line.discount_clp,
        line.product_id, line.version, line.unit_price_clp, item.quantity,
      );
    }),
    ...resolvedPayments.payments.map((payment) => env.DB.prepare(
      "INSERT INTO sale_payments (sale_id, medium, amount_clp, amount_received_clp, card_type, authorization_code) SELECT (SELECT id FROM sales WHERE creation_token = ?), ?, ?, ?, ?, ?",
    ).bind(
      creationToken, payment.medium, payment.amount_clp, payment.amount_received_clp,
      payment.card_type, payment.authorization_code,
    )),
    env.DB.prepare(
      "UPDATE sales SET total_clp = ? WHERE creation_token = ?",
    ).bind(saleQuote.total_clp, creationToken),
  ];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const concurrentDuplicate = await findExistingSale(env.DB, requestKey, ticketCode);
    if (concurrentDuplicate?.byRequest && concurrentDuplicate.sale.ticket_code === ticketCode) {
      const existingSale = await loadVisibleSale(env.DB, concurrentDuplicate.sale.id, staff);
      return existingSale
        ? json({ ...existingSale, idempotent: true })
        : fail(409, "El identificador de solicitud ya fue utilizado.");
    }
    if (concurrentDuplicate && ticketCode && !concurrentDuplicate.byRequest) return fail(409, "El ticket ya está asociado a otra venta.");
    const reason = String(error?.message ?? "");
    if (reason.includes("insufficient_stock") || reason.includes("incomplete_sale") || reason.includes("invalid_sale") || reason.includes("missing_sale") || reason.includes("FOREIGN KEY") || reason.includes("NOT NULL constraint failed: sale_items.sale_id")) {
      return fail(409, "El stock o el catálogo cambió durante el cobro. Revisa el carrito e inténtalo nuevamente.");
    }
    throw error;
  }

  const created = await env.DB.prepare("SELECT id FROM sales WHERE creation_token = ?").bind(creationToken).first();
  if (!created) return fail(500, "No se pudo recuperar el comprobante.");
  const sale = await loadSale(env.DB, created.id);
  if (!sale) return fail(500, "No se pudo recuperar el comprobante.");
  if (ticketCode) {
    const state = await notifyAnalyzer(sale, env);
    if (state === "confirmed") {
      await env.DB.prepare("UPDATE sales SET notification_state = 'confirmed' WHERE id = ?").bind(sale.id).run();
      sale.notification_state = "confirmed";
    } else {
      sale.notification_state = "pending";
    }
  }
  if (ticketAdjustment) {
    await recordAudit(env.DB, request, staff, "ticket_ajustado_en_pos", ticketCode, {
      venta_id: sale.id,
      productos_solicitados: ticketAdjustment.requested_items,
      incidencias: ticketAdjustment.incidencias,
      productos_cobrados: sale.items.map((item) => ({
        sku: item.sku,
        nombre: item.product_name,
        cantidad: item.quantity,
        precio_unitario: item.unit_price_clp,
      })),
    });
  }
  return json(sale, 201);
}

async function retryNotification(request, env, staff, saleId) {
  const sale = await loadVisibleSale(env.DB, saleId, staff);
  if (!sale) return fail(404, "Venta no encontrada.");
  if (!sale.ticket_code) return fail(409, "Esta venta no tiene un ticket del analizador.");
  if (sale.notification_state === "confirmed") return json(sale);
  const state = await notifyAnalyzer(sale, env);
  if (state === "confirmed") {
    await env.DB.prepare("UPDATE sales SET notification_state = 'confirmed' WHERE id = ?").bind(saleId).run();
    sale.notification_state = "confirmed";
  }
  return json(sale, state === "confirmed" ? 200 : 503);
}

async function voidSale(request, env, actor, saleId) {
  const sale = await loadSale(env.DB, saleId);
  if (!sale) return fail(404, "Venta no encontrada.");
  if (sale.status === "voided") return fail(409, "La venta ya está anulada.");
  if (Number(sale.returned_clp) > 0) return fail(409, "Esta venta tiene devoluciones registradas: no se puede anular completa. Usa «Devolver productos» para el resto.");
  let body;
  try { body = await parseJson(request); } catch (error) { return fail(400, error.message); }
  let authorizedBy = null;
  if (actor.role !== "admin") {
    const username = String(body?.admin_usuario ?? "").trim();
    const password = body?.admin_password;
    if (!username || typeof password !== "string" || !password) {
      return fail(403, "La anulación por caja requiere autorización de un administrador.");
    }
    authorizedBy = await env.DB.prepare(
      "SELECT id, username, password_salt, password_hash FROM staff WHERE username = ? COLLATE NOCASE AND role = 'admin' AND active = 1",
    ).bind(username).first();
    if (!authorizedBy || !equalHex(await derivePassword(password, authorizedBy.password_salt), authorizedBy.password_hash)) {
      return fail(403, "Autorización denegada: credenciales de administrador inválidas.");
    }
  }
  const detail = String(body?.motivo ?? body?.reason ?? "").trim();
  const category = String(body?.motivo_predefinido ?? body?.reason_category ?? "").trim();
  const reason = category ? `[${category}] ${detail}`.trim() : detail;
  if (!reason) return fail(400, "El motivo de la anulación es obligatorio.");
  const voidedAt = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      "INSERT INTO sale_void_operations (sale_id, actor_id, authorized_by, reason, created_at) VALUES (?, ?, ?, ?, ?)",
    ).bind(saleId, actor.id, authorizedBy?.id ?? null, reason, voidedAt),
    env.DB.prepare(
      "UPDATE sales SET status = 'voided', void_reason = ?, voided_at = ?, voided_by = ?, void_authorized_by = ? WHERE id = ? AND status = 'completed'",
    ).bind(reason, voidedAt, actor.id, authorizedBy?.id ?? null, saleId),
  ];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const existing = await env.DB.prepare("SELECT status FROM sales WHERE id = ?").bind(saleId).first();
    if (existing?.status === "voided" || String(error?.message).includes("sale_already_voided")) {
      return fail(409, "La venta ya está anulada.");
    }
    const message = String(error?.message ?? "");
    if (message.includes("sale_has_returns")) return fail(409, "Esta venta tiene devoluciones registradas: no se puede anular completa.");
    if (message.includes("sale_void") || message.includes("stale_stock_count") || message.includes("invalid_sale_void")) {
      return fail(409, "No se pudo anular la venta; el estado o el stock cambió. Actualiza el comprobante e inténtalo nuevamente.");
    }
    throw error;
  }
  await recordAudit(env.DB, request, actor, "venta_anulada", saleId, {
    venta_id: saleId,
    total: String(sale.total_clp),
    motivo: reason,
    autorizado_por: authorizedBy && authorizedBy.id !== actor.id ? authorizedBy.username : null,
  });
  return json(await loadSale(env.DB, saleId));
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const mediaResponse = await mediaRoute(request, env);
  if (mediaResponse) return mediaResponse;
  if (path === "/api/health" && request.method === "GET") return json({ ok: true, service: "punto-aparte-pos" });
  if (path === "/api/integracion/stock" && request.method === "POST") return integrationStock(request, env);
  if (path === "/api/auth/login" && request.method === "POST") return login(request, env);
  if (path === "/api/display/ws" && request.method === "GET") {
    // La pantalla del cliente exige una sesión iniciada: el token llega como subprotocolo del WebSocket.
    const token = displayTokenFromProtocols(request.headers.get("sec-websocket-protocol"));
    if (!token) return fail(401, "Debes iniciar sesión para ver la pantalla del cliente.");
    const staff = await authenticate(new Request(request.url, { headers: { authorization: `Bearer ${token}` } }), env);
    return handleDisplayRoute(request, env, staff);
  }
  if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);

  const staff = await authenticate(request, env);
  if (!staff) return fail(401, "Debes iniciar sesión para continuar.");
  if (path === "/api/auth/me" && request.method === "GET") return json({ user: staff });
  if (path === "/api/auth/logout" && request.method === "POST") {
    const token = request.headers.get("authorization").slice(7);
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    await recordAudit(env.DB, request, staff, "logout", staff.id, {});
    return json({ ok: true });
  }
  const extrasResponse = await handleExtrasRoute(request, env, staff);
  if (extrasResponse) return extrasResponse;
  const staffResponse = await handleStaffRoute(request, env, staff);
  if (staffResponse) return staffResponse;
  const displayResponse = await handleDisplayRoute(request, env, staff);
  if (displayResponse) return displayResponse;
  const promotionResponse = await handlePromotionRoute(request, env, staff);
  if (promotionResponse) return promotionResponse;
  const auditResponse = await handleAuditRoute(request, env, staff);
  if (auditResponse) return auditResponse;
  const reportsResponse = await handleReportsRoute(request, env, staff);
  if (reportsResponse) return reportsResponse;
  const priceAdjustmentResponse = await handlePriceAdjustmentRoute(request, env, staff);
  if (priceAdjustmentResponse) return priceAdjustmentResponse;
  const discountResponse = await handleDiscountRoute(request, env, staff);
  if (discountResponse) return discountResponse;
  const catalogResponse = await handleCatalogRoute(request, env, staff);
  if (catalogResponse) return catalogResponse;
  const ticketMatch = path.match(/^\/api\/tickets\/([^/]+)$/);
  if (ticketMatch && request.method === "GET") {
    try {
      return json(await resolveTicket(env.DB, decodeURIComponent(ticketMatch[1]).trim().toUpperCase(), env));
    } catch (error) {
      return fail(error.status || 409, error.message || "No se pudo importar el ticket.");
    }
  }
  if (path === "/api/sales/quote" && request.method === "POST") return quote(request, env, staff);
  if (path === "/api/sales" && request.method === "POST") return checkout(request, env, staff);
  if (path === "/api/sales" && request.method === "GET") {
    const limit = Math.max(1, Math.min(100, Number.parseInt(url.searchParams.get("limit") ?? "30", 10) || 30));
    const { start, end } = santiagoDayRange();
    const query = staff.role === "admin"
      ? "SELECT sales.id, sales.ticket_code, sales.subtotal_clp, sales.discount_clp, sales.iva_clp, sales.total_clp, sales.change_clp, sales.notification_state, sales.status, sales.created_at, staff.display_name AS cashier FROM sales JOIN staff ON staff.id = sales.cashier_id ORDER BY sales.created_at DESC LIMIT ?"
      : "SELECT sales.id, sales.ticket_code, sales.subtotal_clp, sales.discount_clp, sales.iva_clp, sales.total_clp, sales.change_clp, sales.notification_state, sales.status, sales.created_at, staff.display_name AS cashier FROM sales JOIN staff ON staff.id = sales.cashier_id WHERE sales.cashier_id = ? AND sales.created_at >= ? AND sales.created_at < ? ORDER BY sales.created_at DESC LIMIT ?";
    const { results } = await env.DB.prepare(query)
      .bind(...(staff.role === "admin" ? [limit] : [staff.id, start, end, limit])).all();
    return json({ results: results ?? [] });
  }
  const saleMatch = path.match(/^\/api\/sales\/([0-9]+)$/);
  if (saleMatch && request.method === "GET") {
    const sale = await loadVisibleSale(env.DB, saleMatch[1], staff);
    return sale ? json(sale) : fail(404, "Venta no encontrada.");
  }
  const notifyMatch = path.match(/^\/api\/sales\/([0-9]+)\/notify$/);
  if (notifyMatch && request.method === "POST") return retryNotification(request, env, staff, notifyMatch[1]);
  const voidMatch = path.match(/^\/api\/sales\/([0-9]+)\/void$/);
  if (voidMatch && request.method === "POST") return voidSale(request, env, staff, voidMatch[1]);
  return fail(404, "Ruta no implementada.");
}

export default {
  async fetch(request, env) {
    try {
      return await handleApi(request, env);
    } catch (error) {
      return fail(error.status || 500, error.status ? error.message : "Error interno del POS.");
    }
  },
};

export { DisplayRoom };

export const __test = {
  derivePassword,
  sha256,
  PBKDF2_ITERATIONS,
  resolveTicket,
  notifyAnalyzer,
  santiagoDateKey,
  santiagoMidnightUtc,
};
