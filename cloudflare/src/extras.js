// Mejoras del POS (2026-12-07): clientes, apertura y arqueo de caja, devoluciones parciales,
// sugerencia de reposición y fotos de producto. Cada sección indica qué ruta atiende.
import { recordAudit } from "./audit.js";
import { normalizeRut } from "./documents.js";
import { buildXlsx } from "./export-formats.js";
import { santiagoDateKey, santiagoMidnightUtc, nextLocalDate, santiagoDayRange } from "./local-time.js";
import { derivePassword, equalHex } from "./passwords.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, detail) => json({ detalle: detail }, status);
const httpError = (status, message) => Object.assign(new Error(message), { status });

async function readJson(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw httpError(400, "El cuerpo JSON no es válido.");
  }
}

function text(value, label, max, { required = false } = {}) {
  if (value != null && typeof value !== "string") throw httpError(400, `${label} no es válido.`);
  const clean = String(value ?? "").trim();
  if (required && !clean) throw httpError(400, `${label} es obligatorio.`);
  if (clean.length > max) throw httpError(400, `${label} no puede superar ${max} caracteres.`);
  return clean;
}

function clpInteger(value, label) {
  const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (!Number.isInteger(number) || number < 0 || number > 9_000_000_000) throw httpError(400, `${label} debe ser un monto entero en pesos.`);
  return number;
}

const isDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/** Autorización de administración: un admin actúa solo; caja necesita usuario y clave de un admin (igual que anular). */
async function adminAuthorization(db, actor, body, action) {
  if (actor.role === "admin") return null;
  const username = String(body?.admin_usuario ?? "").trim();
  const password = body?.admin_password;
  if (!username || typeof password !== "string" || !password) {
    throw httpError(403, `${action} desde caja requiere autorización de un administrador.`);
  }
  const admin = await db.prepare(
    "SELECT id, username, password_salt, password_hash FROM staff WHERE username = ? COLLATE NOCASE AND role = 'admin' AND active = 1",
  ).bind(username).first();
  if (!admin || !equalHex(await derivePassword(password, admin.password_salt), admin.password_hash)) {
    throw httpError(403, "Autorización denegada: credenciales de administrador inválidas.");
  }
  return admin;
}

// ---------------------------------------------------------------------------
// 4. Clientes: /api/customers
// ---------------------------------------------------------------------------
const CUSTOMER_FIELDS = "id, rut, name, email, phone, business_name, activity, address, notes, active, created_at";

function validateCustomer(body, existing = null) {
  const get = (key) => (Object.hasOwn(body, key) ? body[key] : existing?.[key]);
  const rawRut = text(get("rut"), "El RUT", 14);
  const rut = rawRut ? normalizeRut(rawRut) : null;
  if (rawRut && !rut) throw httpError(400, "El RUT no es válido (revisa el dígito verificador).");
  const email = text(get("email"), "El correo", 200);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpError(400, "El correo no es válido.");
  return {
    rut,
    name: text(get("name"), "El nombre", 200, { required: true }),
    email,
    phone: text(get("phone"), "El teléfono", 40),
    business_name: text(get("business_name"), "La razón social", 200),
    activity: text(get("activity"), "El giro", 150),
    address: text(get("address"), "La dirección", 250),
    notes: text(get("notes"), "La nota", 1000),
    active: Object.hasOwn(body, "active") ? (body.active ? 1 : 0) : (existing?.active ?? 1),
  };
}

async function listCustomers(request, env, staff) {
  const url = new URL(request.url);
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const includeInactive = staff.role === "admin" && url.searchParams.get("inactivos") === "1";
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const rutQuery = query.replace(/[.\s]/g, "");
  const filters = [includeInactive ? "1 = 1" : "c.active = 1"];
  const values = [];
  if (query) {
    filters.push("(c.name LIKE ? ESCAPE '\\' COLLATE NOCASE OR c.business_name LIKE ? ESCAPE '\\' COLLATE NOCASE OR c.email LIKE ? ESCAPE '\\' COLLATE NOCASE OR c.rut LIKE ? ESCAPE '\\')");
    values.push(pattern, pattern, pattern, `%${rutQuery.replace(/[\\%_]/g, "\\$&")}%`);
  }
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.rut, c.name, c.email, c.phone, c.business_name, c.activity, c.address, c.notes, c.active,
            COUNT(s.id) AS purchases, COALESCE(SUM(s.total_clp), 0) AS total_clp, MAX(s.created_at) AS last_purchase
     FROM customers c LEFT JOIN sales s ON s.customer_id = c.id AND s.status = 'completed'
     WHERE ${filters.join(" AND ")}
     GROUP BY c.id ORDER BY c.name COLLATE NOCASE LIMIT 100`,
  ).bind(...values).all();
  return json({ results: results ?? [] });
}

async function createCustomer(request, env, staff) {
  const customer = validateCustomer(await readJson(request));
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      "INSERT INTO customers (id, rut, name, email, phone, business_name, activity, address, notes, active, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(id, customer.rut, customer.name, customer.email, customer.phone, customer.business_name, customer.activity,
      customer.address, customer.notes, customer.active, staff.id).run();
  } catch (error) {
    if (String(error?.message).includes("UNIQUE")) return fail(409, "Ya existe un cliente con ese RUT.");
    throw error;
  }
  await recordAudit(env.DB, request, staff, "cliente_creado", id, { nombre: customer.name, rut: customer.rut });
  return json(await env.DB.prepare(`SELECT ${CUSTOMER_FIELDS} FROM customers WHERE id = ?`).bind(id).first(), 201);
}

async function updateCustomer(request, env, staff, id) {
  if (staff.role !== "admin") return fail(403, "Solo administración puede editar clientes.");
  const existing = await env.DB.prepare(`SELECT ${CUSTOMER_FIELDS} FROM customers WHERE id = ?`).bind(id).first();
  if (!existing) return fail(404, "Cliente no encontrado.");
  const customer = validateCustomer(await readJson(request), existing);
  try {
    await env.DB.prepare(
      "UPDATE customers SET rut = ?, name = ?, email = ?, phone = ?, business_name = ?, activity = ?, address = ?, notes = ?, active = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
    ).bind(customer.rut, customer.name, customer.email, customer.phone, customer.business_name, customer.activity,
      customer.address, customer.notes, customer.active, id).run();
  } catch (error) {
    if (String(error?.message).includes("UNIQUE")) return fail(409, "Ya existe un cliente con ese RUT.");
    throw error;
  }
  await recordAudit(env.DB, request, staff, "cliente_editado", id, { nombre: customer.name, activo: customer.active });
  return json(await env.DB.prepare(`SELECT ${CUSTOMER_FIELDS} FROM customers WHERE id = ?`).bind(id).first());
}

async function customerDetail(env, staff, id) {
  if (staff.role !== "admin") return fail(403, "Solo administración puede ver el historial de un cliente.");
  const customer = await env.DB.prepare(`SELECT ${CUSTOMER_FIELDS} FROM customers WHERE id = ?`).bind(id).first();
  if (!customer) return fail(404, "Cliente no encontrado.");
  const [{ results: sales }, { results: products }] = await Promise.all([
    env.DB.prepare(
      "SELECT s.id, s.created_at, s.total_clp, s.status, s.document_type, st.display_name AS cashier FROM sales s JOIN staff st ON st.id = s.cashier_id WHERE s.customer_id = ? ORDER BY s.created_at DESC LIMIT 100",
    ).bind(id).all(),
    env.DB.prepare(
      "SELECT i.product_name AS name, i.sku, SUM(i.quantity) AS quantity, SUM(i.line_total_clp) AS total FROM sale_items i JOIN sales s ON s.id = i.sale_id WHERE s.customer_id = ? AND s.status = 'completed' GROUP BY i.product_id ORDER BY quantity DESC LIMIT 20",
    ).bind(id).all(),
  ]);
  return json({ ...customer, sales: sales ?? [], top_products: products ?? [] });
}

/** Lo usa el cobro: devuelve el id del cliente activo o lanza un error claro. */
export async function resolveSaleCustomer(db, rawId) {
  if (rawId == null || rawId === "") return null;
  if (typeof rawId !== "string" || rawId.length > 100) throw httpError(400, "El cliente no es válido.");
  const customer = await db.prepare("SELECT id FROM customers WHERE id = ? AND active = 1").bind(rawId).first();
  if (!customer) throw httpError(400, "El cliente elegido no existe o está desactivado.");
  return customer.id;
}

// ---------------------------------------------------------------------------
// 3. Apertura de caja y arqueo: /api/cash/*
// ---------------------------------------------------------------------------
/** Efectivo que debería haber en la caja: fondo inicial + cobros en efectivo − devoluciones pagadas en efectivo. */
export async function cashSummary(db, day) {
  const start = santiagoMidnightUtc(day);
  const end = santiagoMidnightUtc(nextLocalDate(day));
  const [opening, cashSales, cashReturns, allReturns, lastCount] = await Promise.all([
    db.prepare("SELECT c.day, c.opening_cash_clp, c.note, c.created_at, st.display_name AS opened_by FROM cash_openings c JOIN staff st ON st.id = c.opened_by WHERE c.day = ?").bind(day).first(),
    db.prepare("SELECT COALESCE(SUM(p.amount_clp), 0) AS total, COUNT(p.id) AS count FROM sale_payments p JOIN sales s ON s.id = p.sale_id WHERE p.medium = 'efectivo' AND s.status = 'completed' AND s.created_at >= ? AND s.created_at < ?").bind(start, end).first(),
    db.prepare("SELECT COALESCE(SUM(total_clp), 0) AS total FROM sale_returns WHERE refund_medium = 'efectivo' AND created_at >= ? AND created_at < ?").bind(start, end).first(),
    db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(total_clp), 0) AS total FROM sale_returns WHERE created_at >= ? AND created_at < ?").bind(start, end).first(),
    db.prepare("SELECT c.expected_cash_clp, c.counted_cash_clp, c.difference_clp, c.created_at, st.display_name AS counted_by FROM cash_counts c JOIN staff st ON st.id = c.counted_by WHERE c.day = ? ORDER BY c.id DESC LIMIT 1").bind(day).first(),
  ]);
  const openingCash = Number(opening?.opening_cash_clp ?? 0);
  const salesCash = Number(cashSales?.total ?? 0);
  const refundsCash = Number(cashReturns?.total ?? 0);
  return {
    dia: day,
    apertura: opening ?? null,
    fondo_inicial: openingCash,
    efectivo_ventas: salesCash,
    pagos_en_efectivo: Number(cashSales?.count ?? 0),
    devoluciones_efectivo: refundsCash,
    cantidad_devoluciones: Number(allReturns?.count ?? 0),
    total_devoluciones: Number(allReturns?.total ?? 0),
    efectivo_esperado: openingCash + salesCash - refundsCash,
    ultimo_arqueo: lastCount ?? null,
  };
}

async function openCash(request, env, staff) {
  const body = await readJson(request);
  const day = santiagoDateKey();
  const amount = clpInteger(body.fondo_inicial, "El fondo inicial");
  const note = text(body.nota, "La nota", 250);
  const existing = await env.DB.prepare("SELECT opening_cash_clp FROM cash_openings WHERE day = ?").bind(day).first();
  if (existing && staff.role !== "admin") return fail(409, "La caja de hoy ya está abierta. Solo administración puede corregir el fondo inicial.");
  await env.DB.prepare(
    "INSERT INTO cash_openings (day, opening_cash_clp, note, opened_by) VALUES (?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET opening_cash_clp = excluded.opening_cash_clp, note = excluded.note, opened_by = excluded.opened_by, created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
  ).bind(day, amount, note, staff.id).run();
  await recordAudit(env.DB, request, staff, existing ? "apertura_caja_corregida" : "apertura_caja", day, {
    fondo_inicial: amount, fondo_anterior: existing?.opening_cash_clp ?? null, nota: note,
  });
  return json(await cashSummary(env.DB, day), existing ? 200 : 201);
}

/** Arqueo: guarda cuánto efectivo se contó y la diferencia con lo esperado. Lo usa también el cierre de caja. */
export async function recordCashCount(db, request, staff, day, countedValue) {
  const counted = clpInteger(countedValue, "El efectivo contado");
  const summary = await cashSummary(db, day);
  const difference = counted - summary.efectivo_esperado;
  await db.prepare(
    "INSERT INTO cash_counts (day, expected_cash_clp, counted_cash_clp, difference_clp, counted_by) VALUES (?, ?, ?, ?, ?)",
  ).bind(day, summary.efectivo_esperado, counted, difference, staff.id).run();
  await recordAudit(db, request, staff, "arqueo_caja", day, {
    efectivo_esperado: summary.efectivo_esperado, efectivo_contado: counted, diferencia: difference,
  });
  return { ...summary, efectivo_contado: counted, diferencia: difference };
}

// ---------------------------------------------------------------------------
// 5. Devoluciones parciales: /api/sales/:id/returns
// ---------------------------------------------------------------------------
/** Monto de una devolución: proporcional al total de la línea, con redondeo acumulado para que devolver todo sume exacto. */
export function returnAmount(lineTotal, soldQuantity, alreadyReturned, quantity) {
  const cumulative = (units) => Math.floor((lineTotal * units) / soldQuantity + 0.5);
  return cumulative(alreadyReturned + quantity) - cumulative(alreadyReturned);
}

/** Igual que el resto del POS: caja solo ve sus propias ventas del día; administración ve todas. */
function visibleToStaff(sale, staff) {
  if (staff.role === "admin") return true;
  const { start, end } = santiagoDayRange();
  return sale.cashier_id === staff.id && sale.created_at >= start && sale.created_at < end;
}

async function saleReturnState(db, saleId) {
  const sale = await db.prepare("SELECT id, status, cashier_id, created_at, total_clp FROM sales WHERE id = ?").bind(saleId).first();
  if (!sale) return null;
  const [{ results: items }, { results: returns }] = await Promise.all([
    db.prepare(
      "SELECT i.product_id, i.product_name, i.sku, i.quantity, i.line_total_clp, COALESCE((SELECT SUM(r.quantity) FROM sale_return_items r WHERE r.sale_id = i.sale_id AND r.product_id = i.product_id), 0) AS returned FROM sale_items i WHERE i.sale_id = ? ORDER BY i.product_name COLLATE NOCASE",
    ).bind(saleId).all(),
    db.prepare(
      "SELECT r.id, r.created_at, r.reason, r.refund_medium, r.total_clp, st.display_name AS created_by, auth.display_name AS authorized_by FROM sale_returns r JOIN staff st ON st.id = r.created_by LEFT JOIN staff auth ON auth.id = r.authorized_by WHERE r.sale_id = ? ORDER BY r.id",
    ).bind(saleId).all(),
  ]);
  return {
    sale,
    items: (items ?? []).map((item) => ({ ...item, returned: Number(item.returned), returnable: item.quantity - Number(item.returned) })),
    returns: returns ?? [],
    returned_total: (returns ?? []).reduce((sum, row) => sum + Number(row.total_clp), 0),
  };
}

async function createReturn(request, env, staff, saleId) {
  const body = await readJson(request);
  const requestKey = text(body.request_id, "El identificador de la devolución", 100, { required: true });
  const prior = await env.DB.prepare("SELECT id, sale_id FROM sale_returns WHERE request_key = ?").bind(requestKey).first();
  if (prior) {
    if (String(prior.sale_id) !== String(saleId)) return fail(409, "El identificador de la devolución ya fue usado.");
    return json({ ...(await saleReturnState(env.DB, saleId)), return_id: prior.id, idempotent: true });
  }
  const reason = text(body.motivo, "El motivo", 500, { required: true });
  const medium = String(body.medio_reembolso ?? "efectivo");
  if (!["efectivo", "tarjeta", "transferencia"].includes(medium)) return fail(400, "El medio de reembolso no es válido.");
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 200) return fail(400, "Elige al menos un producto para devolver.");

  const state = await saleReturnState(env.DB, saleId);
  if (!state || !visibleToStaff(state.sale, staff)) return fail(404, "Venta no encontrada.");
  if (state.sale.status !== "completed") return fail(409, "No se puede devolver productos de una venta anulada.");
  const authorizedBy = await adminAuthorization(env.DB, staff, body, "La devolución");
  const byProduct = new Map(state.items.map((item) => [item.product_id, item]));
  const lines = [];
  const seen = new Set();
  for (const raw of body.items) {
    const productId = String(raw?.product_id ?? "");
    const quantity = Number(raw?.quantity);
    const item = byProduct.get(productId);
    if (!item || seen.has(productId)) return fail(400, "Un producto de la devolución no pertenece a la venta.");
    if (!Number.isInteger(quantity) || quantity < 1) return fail(400, "Las cantidades a devolver deben ser enteros mayores a cero.");
    if (quantity > item.returnable) return fail(409, `Solo quedan ${item.returnable} unidad(es) por devolver de «${item.product_name}».`);
    seen.add(productId);
    lines.push({ productId, quantity, amount: returnAmount(item.line_total_clp, item.quantity, item.returned, quantity), name: item.product_name });
  }
  const total = lines.reduce((sum, line) => sum + line.amount, 0);
  const statements = [
    env.DB.prepare(
      "INSERT INTO sale_returns (sale_id, request_key, created_by, authorized_by, reason, refund_medium, total_clp) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(saleId, requestKey, staff.id, authorizedBy?.id ?? null, reason, medium, total),
    ...lines.flatMap((line) => [
      env.DB.prepare(
        "INSERT INTO sale_return_items (return_id, sale_id, product_id, quantity, amount_clp) VALUES ((SELECT id FROM sale_returns WHERE request_key = ?), ?, ?, ?, ?)",
      ).bind(requestKey, saleId, line.productId, line.quantity, line.amount),
      // El producto devuelto vuelve al stock y queda en el historial de stock del producto.
      env.DB.prepare(
        "INSERT INTO stock_history (operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) SELECT ?, id, ?, 'adjustment', stock, stock + ?, ? FROM products WHERE id = ?",
      ).bind(`return:${requestKey}:${line.productId}`, staff.id, line.quantity, `Devolución venta ${saleId}: ${reason}`.slice(0, 250), line.productId),
    ]),
  ];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const message = String(error?.message ?? "");
    if (message.includes("return_exceeds_sold")) return fail(409, "Otra devolución de esta venta se registró al mismo tiempo. Revisa las cantidades y vuelve a intentar.");
    if (message.includes("return_sale_not_completed")) return fail(409, "La venta fue anulada mientras registrabas la devolución.");
    if (message.includes("UNIQUE") && message.includes("request_key")) return fail(409, "La devolución ya se estaba registrando. Recarga la venta.");
    throw error;
  }
  const created = await env.DB.prepare("SELECT id FROM sale_returns WHERE request_key = ?").bind(requestKey).first();
  await recordAudit(env.DB, request, staff, "devolucion_parcial", saleId, {
    devolucion_id: created?.id, total: total, medio_reembolso: medium, motivo: reason,
    autorizado_por: authorizedBy?.username ?? null,
    productos: lines.map((line) => ({ producto: line.name, cantidad: line.quantity, monto: line.amount })),
  });
  return json({ ...(await saleReturnState(env.DB, saleId)), return_id: created?.id }, 201);
}

// ---------------------------------------------------------------------------
// 6. Sugerencia de reposición: /api/restock y /api/restock/export.xlsx
// ---------------------------------------------------------------------------
/** Productos activos en o bajo el mínimo. Sugiere pedir lo necesario para llegar al doble del mínimo (al menos 1). */
async function restockData(db, url) {
  const days = Math.max(7, Math.min(90, Number.parseInt(url.searchParams.get("dias") ?? "30", 10) || 30));
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { results } = await db.prepare(
    `SELECT p.id, p.sku, p.barcode, p.name, p.stock, p.minimum_stock, p.cost_price_clp,
            COALESCE(sup.name, '') AS supplier, COALESCE(cat.name, '') AS category,
            COALESCE((SELECT SUM(i.quantity) FROM sale_items i JOIN sales s ON s.id = i.sale_id
                      WHERE i.product_id = p.id AND s.status = 'completed' AND s.created_at >= ?), 0) AS sold_recently
     FROM products p
     LEFT JOIN suppliers sup ON sup.id = p.supplier_id
     LEFT JOIN categories cat ON cat.id = p.category_id
     WHERE p.active = 1 AND p.stock <= p.minimum_stock
     ORDER BY supplier COLLATE NOCASE, p.name COLLATE NOCASE LIMIT 2000`,
  ).bind(since).all();
  const rows = (results ?? []).map((row) => {
    const target = Math.max(row.minimum_stock * 2, row.minimum_stock + 1, Number(row.sold_recently));
    const suggested = Math.max(1, target - row.stock);
    return {
      ...row,
      sold_recently: Number(row.sold_recently),
      suggested,
      estimated_cost: row.cost_price_clp == null ? null : row.cost_price_clp * suggested,
    };
  });
  const groups = new Map();
  for (const row of rows) {
    const key = row.supplier || "Sin proveedor asignado";
    if (!groups.has(key)) groups.set(key, { supplier: key, products: [], units: 0, estimated_cost: 0, missing_cost: 0 });
    const group = groups.get(key);
    group.products.push(row);
    group.units += row.suggested;
    if (row.estimated_cost == null) group.missing_cost += 1;
    else group.estimated_cost += row.estimated_cost;
  }
  return { dias_ventas: days, total_products: rows.length, groups: [...groups.values()] };
}

async function restockXlsx(db, url) {
  const data = await restockData(db, url);
  const header = ["Proveedor", "SKU", "Código de barras", "Producto", "Categoría", "Stock", "Mínimo", `Vendidos (${data.dias_ventas} días)`, "Pedir", "Costo unitario", "Costo estimado"];
  const rows = [header];
  for (const group of data.groups) {
    for (const p of group.products) {
      rows.push([group.supplier, p.sku ?? "", p.barcode ?? "", p.name, p.category, p.stock, p.minimum_stock, p.sold_recently, p.suggested,
        p.cost_price_clp ?? "sin costo", p.estimated_cost ?? ""]);
    }
  }
  const summary = [["Proveedor", "Productos", "Unidades a pedir", "Costo estimado", "Productos sin costo"],
    ...data.groups.map((g) => [g.supplier, g.products.length, g.units, g.estimated_cost, g.missing_cost])];
  const bytes = buildXlsx([{ name: "Por proveedor", rows: summary }, { name: "Detalle", rows }]);
  return new Response(bytes, {
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": `attachment; filename="reposicion-${santiagoDateKey()}.xlsx"`,
    },
  });
}

// ---------------------------------------------------------------------------
// 8. Fotos de producto: /api/products/:id/image (se sirven por /media/<clave>, igual que las promociones)
// ---------------------------------------------------------------------------
const IMAGE_TYPES = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

async function uploadProductImage(request, env, staff, productId) {
  if (staff.role !== "admin") return fail(403, "Solo administración puede cambiar fotos de productos.");
  if (!env.MEDIA) return fail(503, "El almacenamiento R2 no está configurado: no se pueden guardar fotos.");
  const product = await env.DB.prepare("SELECT id, name, image_key FROM products WHERE id = ?").bind(productId).first();
  if (!product) return fail(404, "Producto no encontrado.");
  let form;
  try { form = await request.formData(); } catch { return fail(400, "El formulario no es válido."); }
  const file = form.get("imagen");
  if (!file || typeof file === "string") return fail(400, "Elige una imagen.");
  const ext = IMAGE_TYPES[file.type];
  if (!ext) return fail(400, "La foto debe ser JPG, PNG o WEBP.");
  if (file.size > MAX_IMAGE_BYTES) return fail(413, "La foto no puede pesar más de 2 MB.");
  const key = `${crypto.randomUUID()}/${crypto.randomUUID().replaceAll("-", "")}${ext}`;
  await env.MEDIA.put(key, await file.arrayBuffer(), { httpMetadata: { contentType: file.type } });
  try {
    await env.DB.prepare("UPDATE products SET image_key = ? WHERE id = ?").bind(key, productId).run();
  } catch (error) {
    try { await env.MEDIA.delete(key); } catch { /* se limpia después con «huérfanos» */ }
    throw error;
  }
  if (product.image_key) {
    try { await env.MEDIA.delete(product.image_key); } catch (error) { console.error("Old product image cleanup failed", error); }
  }
  await recordAudit(env.DB, request, staff, "foto_producto", productId, { producto: product.name, accion: "subida" });
  return json({ id: productId, image_key: key, image_url: `/media/${key}` });
}

async function deleteProductImage(request, env, staff, productId) {
  if (staff.role !== "admin") return fail(403, "Solo administración puede cambiar fotos de productos.");
  const product = await env.DB.prepare("SELECT id, name, image_key FROM products WHERE id = ?").bind(productId).first();
  if (!product) return fail(404, "Producto no encontrado.");
  if (!product.image_key) return json({ id: productId, image_key: null });
  await env.DB.prepare("UPDATE products SET image_key = NULL WHERE id = ?").bind(productId).run();
  if (env.MEDIA) {
    try { await env.MEDIA.delete(product.image_key); } catch (error) { console.error("Product image delete failed", error); }
  }
  await recordAudit(env.DB, request, staff, "foto_producto", productId, { producto: product.name, accion: "eliminada" });
  return json({ id: productId, image_key: null });
}

// ---------------------------------------------------------------------------
export async function handleExtrasRoute(request, env, staff) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  try {
    if (path === "/api/customers") {
      if (method === "GET") return await listCustomers(request, env, staff);
      if (method === "POST") return await createCustomer(request, env, staff);
      return fail(405, "Método no permitido.");
    }
    const customerMatch = path.match(/^\/api\/customers\/([^/]+)$/);
    if (customerMatch) {
      const id = decodeURIComponent(customerMatch[1]);
      if (method === "GET") return await customerDetail(env, staff, id);
      if (method === "PATCH") return await updateCustomer(request, env, staff, id);
      return fail(405, "Método no permitido.");
    }
    if (path === "/api/cash/status" && method === "GET") {
      const day = url.searchParams.get("dia");
      if (staff.role !== "admin" && day && day !== santiagoDateKey()) return fail(403, "Caja solo puede ver el día de hoy.");
      const summary = await cashSummary(env.DB, isDate(day) ? day : santiagoDateKey());
      // Caja solo necesita saber si hay apertura; los montos esperados son para administración.
      return json(staff.role === "admin" ? summary : { dia: summary.dia, apertura: summary.apertura });
    }
    if (path === "/api/cash/open" && method === "POST") return await openCash(request, env, staff);
    if (path === "/api/cash/count" && method === "POST") {
      if (staff.role !== "admin") return fail(403, "Solo administración puede registrar el arqueo.");
      const body = await readJson(request);
      const day = isDate(body.dia) ? body.dia : santiagoDateKey();
      return json(await recordCashCount(env.DB, request, staff, day, body.efectivo_contado), 201);
    }
    const returnMatch = path.match(/^\/api\/sales\/([0-9]+)\/returns$/);
    if (returnMatch) {
      const saleId = returnMatch[1];
      if (method === "GET") {
        const state = await saleReturnState(env.DB, saleId);
        if (!state) return fail(404, "Venta no encontrada.");
        if (!visibleToStaff(state.sale, staff)) return fail(404, "Venta no encontrada.");
        return json(state);
      }
      if (method === "POST") return await createReturn(request, env, staff, saleId);
      return fail(405, "Método no permitido.");
    }
    if (path === "/api/restock" && method === "GET") {
      if (staff.role !== "admin") return fail(403, "Solo administración puede ver la sugerencia de reposición.");
      return json(await restockData(env.DB, url));
    }
    if (path === "/api/restock/export.xlsx" && method === "GET") {
      if (staff.role !== "admin") return fail(403, "Solo administración puede exportar la reposición.");
      return await restockXlsx(env.DB, url);
    }
    const imageMatch = path.match(/^\/api\/products\/([^/]+)\/image$/);
    if (imageMatch) {
      const id = decodeURIComponent(imageMatch[1]);
      if (method === "PUT" || method === "POST") return await uploadProductImage(request, env, staff, id);
      if (method === "DELETE") return await deleteProductImage(request, env, staff, id);
      return fail(405, "Método no permitido.");
    }
  } catch (error) {
    if (error.status) return fail(error.status, error.message);
    throw error;
  }
  return null;
}

export const __extrasTest = { returnAmount, validateCustomer };
