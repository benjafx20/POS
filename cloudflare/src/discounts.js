const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, detail) => json({ detalle: detail }, status);

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw Object.assign(new Error("El cuerpo JSON no es válido."), { status: 400 });
  }
}

function ruleName(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 150) {
    throw new Error("El nombre es obligatorio (máximo 150 caracteres).");
  }
  return value.trim();
}

function rulePercentage(value) {
  if (typeof value === "boolean" || value == null) throw new Error("El porcentaje debe estar entre 1 y 100.");
  const text = String(value).trim().replace(",", ".");
  const match = text.match(/^(\d{1,3})(?:\.(\d{1,2}))?$/);
  if (!match) throw new Error("El porcentaje debe estar entre 1 y 100 con hasta dos decimales.");
  const basisPoints = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (basisPoints < 100 || basisPoints > 10000) throw new Error("El porcentaje debe estar entre 1 y 100.");
  return basisPoints;
}

function normalizeRule(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("La regla no es válida.");
  const name = ruleName(body.name);
  const percentage_bp = rulePercentage(body.percentage);
  const scope = body.scope;
  if (!["GENERAL", "CATEGORY", "BRAND"].includes(scope)) throw new Error("El ámbito debe ser general, categoría o marca.");
  if (scope !== "CATEGORY" && body.category_id != null && String(body.category_id).trim()) {
    throw new Error("La categoría solo puede definirse para una regla de categoría.");
  }
  if (scope !== "BRAND" && body.brand_id != null && String(body.brand_id).trim()) {
    throw new Error("La marca solo puede definirse para una regla de marca.");
  }
  const category_id = scope === "CATEGORY" ? String(body.category_id ?? "").trim() : null;
  const brand_id = scope === "BRAND" ? String(body.brand_id ?? "").trim() : null;
  if ((scope === "CATEGORY" && !category_id) || (scope === "BRAND" && !brand_id)) {
    throw new Error("Selecciona la categoría o marca correspondiente.");
  }
  if (category_id && category_id.length > 100 || brand_id && brand_id.length > 100) {
    throw new Error("La referencia de categoría o marca no es válida.");
  }
  const active = body.active === undefined ? 1
    : body.active === true || body.active === 1 ? 1
      : body.active === false || body.active === 0 ? 0 : null;
  if (active == null) throw new Error("El estado de la regla no es válido.");
  return { name, percentage_bp, scope, category_id, brand_id, active };
}

async function referenceExists(db, table, id) {
  return Boolean(await db.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(id).first());
}

async function saveRule(request, env, ruleId = null) {
  let body;
  try {
    body = await readJson(request);
  } catch (error) {
    return fail(error.status || 400, error.message);
  }
  let current = null;
  if (ruleId) {
    current = await env.DB.prepare("SELECT id, name, percentage_bp, scope, category_id, brand_id, active FROM discount_rules WHERE id = ?")
      .bind(ruleId).first();
    if (!current) return fail(404, "Regla de descuento no encontrada.");
  }
  const input = {
    ...current,
    ...body,
    percentage: body.percentage ?? (current ? Number(current.percentage_bp) / 100 : undefined),
  };
  if (Object.hasOwn(body, "percentage_bp")) input.percentage = Number(body.percentage_bp) / 100;
  let rule;
  try {
    rule = normalizeRule(input);
  } catch (error) {
    return fail(400, error.message);
  }
  if (rule.scope === "CATEGORY" && !(await referenceExists(env.DB, "categories", rule.category_id))) {
    return fail(400, "La categoría seleccionada no existe.");
  }
  if (rule.scope === "BRAND" && !(await referenceExists(env.DB, "brands", rule.brand_id))) {
    return fail(400, "La marca seleccionada no existe.");
  }
  if (ruleId) {
    await env.DB.prepare(
      "UPDATE discount_rules SET name = ?, percentage_bp = ?, scope = ?, category_id = ?, brand_id = ?, active = ? WHERE id = ?",
    ).bind(rule.name, rule.percentage_bp, rule.scope, rule.category_id, rule.brand_id, rule.active, ruleId).run();
    return json({ id: Number(ruleId), ...rule, percentage: rule.percentage_bp / 100 });
  }
  const result = await env.DB.prepare(
    "INSERT INTO discount_rules (name, percentage_bp, scope, category_id, brand_id, active) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(rule.name, rule.percentage_bp, rule.scope, rule.category_id, rule.brand_id, rule.active).run();
  return json({ id: result.meta?.last_row_id, ...rule, percentage: rule.percentage_bp / 100 }, 201);
}

export async function handleDiscountRoute(request, env, staff) {
  const path = new URL(request.url).pathname;
  const method = request.method;
  const match = path.match(/^\/api\/discount-rules(?:\/([0-9]+))?$/);
  if (!match) return null;
  const ruleId = match[1] ?? null;
  if (method === "GET" && !ruleId) {
    const admin = staff.role === "admin";
    const { results } = await env.DB.prepare(
      `SELECT discount_rules.id, discount_rules.name, discount_rules.percentage_bp, discount_rules.percentage_bp / 100.0 AS percentage, discount_rules.scope, discount_rules.category_id, categories.name AS category, discount_rules.brand_id, brands.name AS brand, discount_rules.active FROM discount_rules LEFT JOIN categories ON categories.id = discount_rules.category_id LEFT JOIN brands ON brands.id = discount_rules.brand_id ${admin ? "" : "WHERE discount_rules.active = 1 AND discount_rules.scope = 'GENERAL'"} ORDER BY discount_rules.percentage_bp DESC, discount_rules.id`,
    ).all();
    return json({ results: results ?? [] });
  }
  if (staff.role !== "admin") return fail(403, "Solo administración puede gestionar reglas de descuento.");
  if (method === "POST" && !ruleId) return saveRule(request, env);
  if (method === "PATCH" && ruleId) return saveRule(request, env, ruleId);
  if (method === "DELETE" && ruleId) {
    const result = await env.DB.prepare("UPDATE discount_rules SET active = 0 WHERE id = ?").bind(ruleId).run();
    return result.meta?.changes ? json({ id: Number(ruleId), active: 0 }) : fail(404, "Regla de descuento no encontrada.");
  }
  return fail(405, "Método no permitido.");
}

export const __discountTest = { normalizeRule, rulePercentage };
