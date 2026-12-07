// Ajustes de precios masivos (solo administración). Portado de apps/inventario/precios.py del POS de referencia:
// - «margen»: sube o baja el precio de VENTA actual en un porcentaje (sin fórmulas de costo).
// - «personalizado»: aumenta o disminuye venta o costo en porcentaje o en monto fijo.
// Redondeo a pesos enteros, medio peso hacia arriba (ROUND_HALF_UP). Protección opcional: la venta nueva no queda bajo el costo.
// Flujo igual a la referencia: «Comprobar» (vista previa sin escribir) y luego «Aplicar», que recalcula en el servidor.
import { recordAudit } from "./audit.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, detail) => json({ detalle: detail }, status);

export const SAMPLE_SIZE = 15; // MUESTRA en la referencia
const MAX_PRICE = 9_000_000_000; // CHECK de products y price_history
const MAX_HUNDREDTHS = 100_000_000; // 1.000.000,00 (porcentaje o monto): evita desbordes

function inputError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

// Convierte «10», «10,5» o «10.25» en centésimas enteras (1000, 1050, 1025) sin errores de coma flotante.
export function parseHundredths(value, label) {
  const text = String(value ?? "").trim().replace(",", ".");
  const match = text.match(/^(\d{1,9})(?:\.(\d{1,2}))?$/);
  if (!match) throw inputError(`${label} debe ser un número positivo con hasta 2 decimales.`);
  const hundredths = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (hundredths <= 0) throw inputError(`${label} debe ser mayor a cero.`);
  if (hundredths > MAX_HUNDREDTHS) throw inputError(`${label} es demasiado grande.`);
  return hundredths;
}

// numerator / denominator redondeado a entero, mitades lejos de cero (Decimal ROUND_HALF_UP).
function roundHalfUp(numerator, denominator) {
  const magnitude = Math.floor((Math.abs(numerator) * 2 + denominator) / (denominator * 2));
  return numerator < 0 ? -magnitude : magnitude; // -0 se comporta como 0, igual que Decimal("-0") en la referencia
}

const hundredthsText = (hundredths) => {
  const whole = Math.floor(hundredths / 100);
  const cents = hundredths % 100;
  return cents ? `${whole},${String(cents).padStart(2, "0").replace(/0$/, "")}` : String(whole);
};
const clp = (value) => new Intl.NumberFormat("es-CL").format(value);

export function normalizeAdjustment(body) {
  const kind = body?.tipo;
  if (kind !== "margen" && kind !== "personalizado") throw inputError("Tipo de ajuste inválido.");
  const scope = body.alcance === "categoria" ? "categoria" : "todos";
  const categoryId = scope === "categoria" ? String(body.categoria_id ?? "").trim() : null;
  if (scope === "categoria" && !categoryId) throw inputError("Elige la categoría a ajustar.");
  const protect = body.omitir === true || body.omitir === "1" || body.omitir === 1;
  if (kind === "margen") {
    const direction = body.sentido;
    if (!["subir", "aumentar", "bajar", "disminuir"].includes(direction)) throw inputError("La acción debe ser subir o bajar precios.");
    const up = direction === "subir" || direction === "aumentar";
    const percent = parseHundredths(body.porcentaje, "El porcentaje");
    if (!up && percent > 10_000) throw inputError("Para bajar precios el porcentaje no puede superar 100%.");
    return {
      kind, scope, categoryId, protect, field: "venta", up, mode: "porcentaje", amount: percent,
      rule: `${up ? "Subir" : "Bajar"} precios ${hundredthsText(percent)}% sobre el precio de venta actual`,
    };
  }
  const field = body.campo;
  if (field !== "venta" && field !== "costo") throw inputError("Campo objetivo inválido.");
  if (body.sentido !== "aumentar" && body.sentido !== "disminuir") throw inputError("Sentido inválido.");
  const mode = body.tipo_valor;
  if (mode !== "porcentaje" && mode !== "monto") throw inputError("Tipo de ajuste inválido.");
  const amount = parseHundredths(body.valor, "El valor del ajuste");
  const up = body.sentido === "aumentar";
  const unit = mode === "porcentaje" ? `${hundredthsText(amount)}%` : `$${hundredthsText(amount)} CLP`;
  return {
    kind, scope, categoryId, protect, field, up, mode, amount,
    rule: `${up ? "Aumentar" : "Disminuir"} ${field === "venta" ? "Precio de venta" : "Precio de costo"} en ${unit}`,
  };
}

// Equivale a calcular_margen / calcular_personalizado. products: [{ cost_price_clp, price_clp, ... }].
export function computeChanges(products, adjustment) {
  const changes = [];
  let skipped = 0;
  let withoutCost = 0;
  for (const product of products) {
    // price_history exige un costo (new_cost_clp NOT NULL): los productos con costo sin verificar no se tocan.
    if (product.cost_price_clp == null) {
      withoutCost += 1;
      continue;
    }
    const previous = adjustment.field === "venta" ? product.price_clp : product.cost_price_clp;
    const sign = adjustment.up ? 1 : -1;
    const next = adjustment.mode === "porcentaje"
      ? roundHalfUp(previous * 10_000 + sign * previous * adjustment.amount, 10_000)
      : roundHalfUp(previous * 100 + sign * adjustment.amount, 100);
    if (next < 0) {
      skipped += 1;
      continue;
    }
    if (adjustment.protect && adjustment.field === "venta" && product.cost_price_clp > 0 && next < product.cost_price_clp) {
      skipped += 1;
      continue;
    }
    if (next === previous) continue;
    if (next > MAX_PRICE) throw inputError(`El precio de ${product.sku || product.name} superaría el máximo permitido. Usa un ajuste menor.`);
    changes.push({ product, previous, next });
  }
  return { changes, skipped, withoutCost };
}

const sampleRow = ({ product, previous, next }) => ({
  sku: product.sku ?? "", nombre: product.name, categoria: product.category ?? "", anterior: previous, nuevo: next,
});

async function loadScope(db, adjustment) {
  let categoryName = "";
  if (adjustment.scope === "categoria") {
    const category = await db.prepare("SELECT id, name FROM categories WHERE id = ?").bind(adjustment.categoryId).first();
    if (!category) throw inputError("La categoría elegida no existe.");
    categoryName = category.name;
  }
  const where = adjustment.scope === "categoria" ? "products.active = 1 AND products.category_id = ?" : "products.active = 1";
  const statement = db.prepare(
    `SELECT products.id, products.sku, products.name, products.cost_price_clp, products.price_clp, products.version, categories.name AS category FROM products LEFT JOIN categories ON categories.id = products.category_id WHERE ${where} ORDER BY products.name COLLATE NOCASE, products.id`,
  );
  const { results } = await (adjustment.scope === "categoria" ? statement.bind(adjustment.categoryId) : statement).all();
  return { products: results ?? [], categoryName };
}

async function readBody(request) {
  try {
    const text = await request.text();
    if (text.length > 4096) throw new Error("too_large");
    return JSON.parse(text);
  } catch {
    throw inputError("Solicitud inválida.");
  }
}

async function prepare(request, env) {
  const adjustment = normalizeAdjustment(await readBody(request));
  const { products, categoryName } = await loadScope(env.DB, adjustment);
  return { adjustment, categoryName, ...computeChanges(products, adjustment) };
}

function summary(adjustment, categoryName, changes, skipped, withoutCost) {
  return {
    regla: adjustment.rule,
    alcance: adjustment.scope,
    categoria: categoryName,
    total: changes.length,
    omitidos: skipped,
    sin_costo: withoutCost,
    filas: changes.slice(0, SAMPLE_SIZE).map(sampleRow),
  };
}

async function preview(request, env) {
  const { adjustment, categoryName, changes, skipped, withoutCost } = await prepare(request, env);
  return json(summary(adjustment, categoryName, changes, skipped, withoutCost));
}

async function apply(request, env, staff) {
  const { adjustment, categoryName, changes, skipped, withoutCost } = await prepare(request, env);
  if (!changes.length) {
    return json({ ...summary(adjustment, categoryName, changes, skipped, withoutCost), aplicados: 0, mensaje: "Ningún producto cambió de precio (revisa la regla o la protección)." });
  }
  const token = crypto.randomUUID();
  const column = adjustment.field === "venta" ? "price_clp" : "cost_price_clp";
  // Un solo parámetro JSON con todos los cambios: pocas consultas aunque sean miles de productos (límite del plan Free).
  const payload = JSON.stringify(changes.map(({ product, next }) => ({
    id: product.id, v: product.version, n: next, c: product.cost_price_clp, s: product.price_clp,
  })));
  const reason = `Ajuste masivo: ${adjustment.rule}${categoryName ? ` (categoría ${categoryName})` : ""}`.slice(0, 250);
  try {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE products SET ${column} = (SELECT value ->> 'n' FROM json_each(?1) WHERE value ->> 'id' = products.id), version = version + 1, mutation_token = ?2 WHERE id IN (SELECT value ->> 'id' FROM json_each(?1)) AND version = (SELECT value ->> 'v' FROM json_each(?1) WHERE value ->> 'id' = products.id) AND active = 1`,
      ).bind(payload, token),
      env.DB.prepare(
        "INSERT INTO price_history (product_id, changed_by, previous_cost_clp, new_cost_clp, previous_sale_clp, new_sale_clp, reason) SELECT products.id, ?2, item.value ->> 'c', products.cost_price_clp, item.value ->> 's', products.price_clp, ?3 FROM products JOIN json_each(?1) item ON item.value ->> 'id' = products.id WHERE products.mutation_token = ?4",
      ).bind(payload, staff.id, reason, token),
      // Si algún producto cambió entre la lectura y la escritura, el conteo no calza, queda NULL y se revierte todo.
      env.DB.prepare(
        "INSERT INTO price_adjustments (created_by, kind, scope, category_id, category_name, target_field, rule, affected_products, skipped_products, detail_json, mutation_token) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, (SELECT CASE WHEN COUNT(*) = ?8 THEN COUNT(*) END FROM products WHERE mutation_token = ?11), ?9, ?10, ?11)",
      ).bind(staff.id, adjustment.kind, adjustment.scope, adjustment.categoryId, categoryName, adjustment.field, adjustment.rule, changes.length, skipped, JSON.stringify(changes.slice(0, SAMPLE_SIZE).map(sampleRow)), token),
    ]);
  } catch {
    return fail(409, "Algún producto cambió mientras se aplicaba el ajuste. No se modificó ningún precio: vuelve a comprobar y aplicar.");
  }
  const saved = await env.DB.prepare("SELECT id FROM price_adjustments WHERE mutation_token = ?").bind(token).first();
  await recordAudit(env.DB, request, staff, "ajuste_precios", saved?.id ?? null, {
    ajuste: adjustment.kind,
    alcance: adjustment.scope,
    categoria: categoryName,
    regla: adjustment.rule,
    productos_afectados: changes.length,
  });
  return json({
    ...summary(adjustment, categoryName, changes, skipped, withoutCost),
    id: saved?.id ?? null,
    aplicados: changes.length,
    mensaje: `Ajuste aplicado a ${changes.length} producto(s). (${skipped} omitidos por protección).`,
  }, 201);
}

async function history(env) {
  const { results } = await env.DB.prepare(
    "SELECT adj.id, adj.kind, adj.scope, adj.category_name, adj.target_field, adj.rule, adj.affected_products, adj.skipped_products, adj.detail_json, adj.created_at, staff.display_name AS created_by FROM price_adjustments adj JOIN staff ON staff.id = adj.created_by ORDER BY adj.created_at DESC, adj.id DESC LIMIT 60",
  ).all();
  return json({
    ajustes: (results ?? []).map((row) => {
      let detail = [];
      try { detail = JSON.parse(row.detail_json); } catch { detail = []; }
      const { detail_json: _omit, ...rest } = row;
      return { ...rest, detalle: detail };
    }),
  });
}

export async function handlePriceAdjustmentRoute(request, env, staff) {
  const path = new URL(request.url).pathname;
  if (path !== "/api/price-adjustments" && path !== "/api/price-adjustments/preview") return null;
  if (staff.role !== "admin") return fail(403, "Solo administración puede ajustar precios.");
  try {
    if (path === "/api/price-adjustments/preview" && request.method === "POST") return await preview(request, env);
    if (path === "/api/price-adjustments" && request.method === "POST") return await apply(request, env, staff);
    if (path === "/api/price-adjustments" && request.method === "GET") return await history(env);
  } catch (error) {
    if (error.status) return fail(error.status, error.message);
    throw error;
  }
  return fail(405, "Método no permitido.");
}
