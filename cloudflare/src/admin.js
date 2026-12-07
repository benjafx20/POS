import { makePasswordHash as passwordHash } from "./passwords.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, detail) => json({ detalle: detail }, status);
// El cobro lo hace el POS: la aplicación solo tiene el rol Vendedor (más la cuenta de administración). El rol «Cajero» ya no se asigna.
const ROLES = new Set(["Administrador", "Vendedor"]);

function text(value, label, maximum) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maximum) {
    throw new Error(`${label} es obligatorio y no puede superar ${maximum} caracteres.`);
  }
  return value.trim();
}

function integer(value, label, minimum = 0, maximum = 2_147_483_647) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} debe ser un entero entre ${minimum} y ${maximum}.`);
  }
  return value;
}

async function bodyJson(request) {
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new Error("El cuerpo JSON no es válido.");
  }
}

async function audit(db, request, actor, eventType, targetId, details) {
  await db.prepare(
    "INSERT INTO audit_events (event_type, actor_id, actor_username, actor_role, target_id, details_json, client_ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    eventType,
    actor.id,
    actor.username,
    actor.role,
    targetId == null ? null : String(targetId),
    JSON.stringify(details),
    request.headers.get("cf-connecting-ip"),
    new Date().toISOString(),
  ).run();
}

async function usersRoute(request, env, actor, method, path) {
  const match = path.match(/^\/api\/admin\/users(?:\/(\d+))?$/);
  if (!match) return null;
  if (method === "GET" && !match[1]) {
    const { results } = await env.DB.prepare(
      "SELECT id, username, role, active FROM users ORDER BY username COLLATE NOCASE",
    ).all();
    return json({ results: results ?? [] });
  }
  if (method === "POST" && !match[1]) {
    let body;
    try { body = await bodyJson(request); } catch (error) { return fail(400, error.message); }
    let username;
    let role;
    let hash;
    try {
      username = text(body.username, "El usuario", 150);
      role = text(body.role, "El rol", 30);
      if (!ROLES.has(role)) throw new Error("El rol no es válido.");
      if (body.password !== body.confirm_password) throw new Error("Las contraseñas no coinciden.");
      hash = await passwordHash(body.password);
    } catch (error) {
      return fail(400, error.message);
    }
    try {
      const result = await env.DB.prepare(
        "INSERT INTO users (username, password_hash, role, active) VALUES (?, ?, ?, 1) RETURNING id",
      ).bind(username, hash, role).first();
      await audit(env.DB, request, actor, "usuario_creado", result.id, { username, role });
      return json({ id: result.id, username, role, active: 1 }, 201);
    } catch (error) {
      if (String(error?.message).includes("UNIQUE")) return fail(409, "Ya existe ese nombre de usuario.");
      throw error;
    }
  }
  if (!match[1]) return fail(405, "Método no permitido.");
  const id = Number(match[1]);
  const current = await env.DB.prepare("SELECT id, username, role, active FROM users WHERE id = ?").bind(id).first();
  if (!current) return fail(404, "Usuario no encontrado.");
  if (method !== "PATCH") return fail(405, "Método no permitido.");

  let body;
  try { body = await bodyJson(request); } catch (error) { return fail(400, error.message); }
  const username = current.username;
  const role = Object.hasOwn(body, "role") ? body.role : current.role;
  const active = Object.hasOwn(body, "active")
    ? body.active === true || body.active === 1 ? 1 : body.active === false || body.active === 0 ? 0 : null
    : current.active;
  if (!ROLES.has(role) || active == null) return fail(400, "El rol o estado de usuario no es válido.");
  if (actor.id === id && active === 0) return fail(400, "No puedes desactivar tu propia cuenta.");
  let hash;
  if (Object.hasOwn(body, "password") || Object.hasOwn(body, "confirm_password")) {
    if (body.password !== body.confirm_password) return fail(400, "Las contraseñas no coinciden.");
    try { hash = await passwordHash(body.password); } catch (error) { return fail(400, error.message); }
  }
  try {
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET role = ?, active = ?, password_hash = COALESCE(?, password_hash) WHERE id = ?")
        .bind(role, active, hash ?? null, id),
      ...(active === 0 || hash
        ? [env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(id)]
        : []),
    ]);
  } catch (error) {
    if (String(error?.message).includes("last_active_admin")) return fail(409, "No puedes desactivar ni degradar al único administrador activo.");
    throw error;
  }
  const eventType = hash ? "password_reseteada" : active !== current.active
    ? `usuario_${active ? "activado" : "desactivado"}`
    : "usuario_editado";
  await audit(env.DB, request, actor, eventType, id, { username, role, active: Boolean(active) });
  return json({ ...current, role, active });
}

// La gama (Económica/Premium) ya no se gestiona desde la administración: queda como un detalle interno
// (ver migración 0004_gama_unica.sql) y solo se resuelve automáticamente en defaultGamaId().
const CATALOG = {
  articles: {
    table: "articulo",
    label: "El artículo",
    maximum: 120,
    fields: "id, nombre",
  },
};

/** Devuelve el id de la única gama interna, creándola si todavía no existe (self-heal si faltó la migración). */
async function defaultGamaId(env) {
  const existing = await env.DB.prepare("SELECT id FROM gama ORDER BY id LIMIT 1").first();
  if (existing) return existing.id;
  const created = await env.DB.prepare("INSERT INTO gama (nombre) VALUES ('General') RETURNING id").first();
  return created.id;
}

async function lookupRoute(request, env, actor, method, path, kind) {
  const definition = CATALOG[kind];
  if (!definition) return null;
  const match = path.match(new RegExp(`^/api/admin/catalog/${kind}(?:/(\\d+))?$`));
  if (!match) return null;
  if (method === "GET" && !match[1]) {
    const { results } = await env.DB.prepare(
      `SELECT ${definition.fields} FROM ${definition.table} ORDER BY nombre COLLATE NOCASE`,
    ).all();
    return json({ results: results ?? [] });
  }
  let body;
  try { body = await bodyJson(request); } catch (error) { return fail(400, error.message); }
  let name;
  try { name = text(body.nombre, definition.label, definition.maximum); } catch (error) { return fail(400, error.message); }
  try {
    if (method === "POST" && !match[1]) {
      const created = await env.DB.prepare(
        `INSERT INTO ${definition.table} (nombre) VALUES (?) RETURNING id`,
      ).bind(name).first();
      await audit(env.DB, request, actor, "catalogo_creado", created.id, { tipo: kind, nombre: name });
      return json({ id: created.id, nombre: name }, 201);
    }
    if (method === "PATCH" && match[1]) {
      const id = Number(match[1]);
      const updated = await env.DB.prepare(
        `UPDATE ${definition.table} SET nombre = ? WHERE id = ? RETURNING id, nombre`,
      ).bind(name, id).first();
      if (!updated) return fail(404, "Elemento no encontrado.");
      await audit(env.DB, request, actor, "catalogo_editado", id, { tipo: kind, nombre: name });
      return json(updated);
    }
    return fail(405, "Método no permitido.");
  } catch (error) {
    if (String(error?.message).includes("UNIQUE")) return fail(409, "Ya existe ese artículo.");
    if (String(error?.message).includes("FOREIGN KEY")) return fail(409, "El elemento tiene productos asociados y no se puede eliminar.");
    throw error;
  }
}

async function productsRoute(request, env, actor, method, path) {
  const match = path.match(/^\/api\/admin\/products(?:\/(\d+))?$/);
  if (!match) return null;
  const id = match[1] ? Number(match[1]) : null;
  if (method === "GET" && !id) {
    const query = new URL(request.url).searchParams.get("q")?.trim().slice(0, 100) ?? "";
    const { results } = await env.DB.prepare(
      "SELECT product.id, product.sku, product.nombre, product.articulo_id, article.nombre AS articulo, product.gama_id, range.nombre AS gama, product.precio, product.stock, product.marca, product.codigo_barras, product.categoria FROM producto product JOIN articulo article ON article.id = product.articulo_id JOIN gama range ON range.id = product.gama_id WHERE ? = '' OR product.nombre LIKE '%' || ? || '%' COLLATE NOCASE OR product.sku LIKE '%' || ? || '%' COLLATE NOCASE ORDER BY product.nombre COLLATE NOCASE LIMIT 200",
    ).bind(query, query, query).all();
    return json({ results: results ?? [] });
  }
  let body;
  try { body = await bodyJson(request); } catch (error) { return fail(400, error.message); }
  let product;
  try {
    product = {
      sku: text(body.sku, "El SKU", 40),
      nombre: text(body.nombre, "El nombre", 150),
      articulo_id: integer(body.articulo_id, "El artículo", 1),
      // La gama ya no la elige nadie: se resuelve siempre al valor interno único, aunque el cliente envíe otra cosa.
      gama_id: await defaultGamaId(env),
      precio: integer(body.precio, "El precio", 0, 2_147_483_647),
      stock: integer(body.stock, "El stock", 0, 2_147_483_647),
      marca: typeof body.marca === "string" ? body.marca.trim().slice(0, 60) : "",
      codigo_barras: typeof body.codigo_barras === "string" ? body.codigo_barras.trim().slice(0, 30) : "",
      categoria: typeof body.categoria === "string" ? body.categoria.trim().slice(0, 60) : "",
    };
  } catch (error) {
    return fail(400, error.message);
  }
  const refs = await env.DB.prepare("SELECT 1 AS ok FROM articulo WHERE id = ?").bind(product.articulo_id).first();
  if (!refs?.ok) return fail(400, "El artículo seleccionado no existe.");
  try {
    if (method === "POST" && !id) {
      const created = await env.DB.prepare(
        "INSERT INTO producto (sku, nombre, articulo_id, gama_id, precio, stock, marca, codigo_barras, categoria) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      ).bind(...Object.values(product)).first();
      await audit(env.DB, request, actor, "producto_creado", created.id, product);
      return json({ id: created.id, ...product }, 201);
    }
    if (method === "PATCH" && id) {
      const updated = await env.DB.prepare(
        "UPDATE producto SET sku = ?, nombre = ?, articulo_id = ?, gama_id = ?, precio = ?, stock = ?, marca = ?, codigo_barras = ?, categoria = ? WHERE id = ? RETURNING id",
      ).bind(...Object.values(product), id).first();
      if (!updated) return fail(404, "Producto no encontrado.");
      await audit(env.DB, request, actor, "producto_editado", id, product);
      return json({ id, ...product });
    }
    return fail(405, "Método no permitido.");
  } catch (error) {
    if (String(error?.message).includes("UNIQUE")) return fail(409, "Ya existe ese SKU.");
    throw error;
  }
}

async function synonymsRoute(request, env, actor, method, path) {
  const match = path.match(/^\/api\/admin\/synonyms(?:\/(\d+))?$/);
  if (!match) return null;
  if (method === "GET" && !match[1]) {
    const { results } = await env.DB.prepare(
      "SELECT synonyms.id, synonyms.texto, synonyms.articulo_id, article.nombre AS articulo, synonyms.aprobado FROM sinonimos synonyms JOIN articulo article ON article.id = synonyms.articulo_id ORDER BY synonyms.aprobado, synonyms.texto COLLATE NOCASE LIMIT 500",
    ).all();
    return json({ results: results ?? [] });
  }
  if (method !== "PATCH" || !match[1]) return fail(405, "Método no permitido.");
  let body;
  try { body = await bodyJson(request); } catch (error) { return fail(400, error.message); }
  const id = Number(match[1]);
  const current = await env.DB.prepare("SELECT id, articulo_id, aprobado FROM sinonimos WHERE id = ?").bind(id).first();
  if (!current) return fail(404, "Sinónimo no encontrado.");
  const approved = body.aprobado === true || body.aprobado === 1 ? 1
    : body.aprobado === false || body.aprobado === 0 ? 0 : null;
  if (approved == null) return fail(400, "El estado de aprobación no es válido.");
  const articleId = body.articulo_id == null ? current.articulo_id : integer(body.articulo_id, "El artículo", 1);
  const article = await env.DB.prepare("SELECT id FROM articulo WHERE id = ?").bind(articleId).first();
  if (!article) return fail(400, "El artículo seleccionado no existe.");
  const updated = await env.DB.prepare(
    "UPDATE sinonimos SET articulo_id = ?, aprobado = ? WHERE id = ? RETURNING id, texto, articulo_id, aprobado",
  ).bind(articleId, approved, id).first();
  await audit(env.DB, request, actor, approved ? "sinonimo_aprobado" : "sinonimo_rechazado", id, {
    articulo_id: articleId,
  });
  return json(updated);
}

async function auditRoute(request, env, method, path) {
  if (path !== "/api/admin/audit") return null;
  if (method !== "GET") return fail(405, "Método no permitido.");
  const params = new URL(request.url).searchParams;
  const type = (params.get("tipo") ?? "").trim();
  const username = (params.get("usuario") ?? "").trim();
  const from = (params.get("fecha_desde") ?? "").trim();
  const through = (params.get("fecha_hasta") ?? "").trim();
  const isDate = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
  };
  if (type.length > 100 || username.length > 100) return fail(400, "El filtro es demasiado largo.");
  if ((from && !isDate(from)) || (through && !isDate(through))) return fail(400, "Las fechas deben tener el formato AAAA-MM-DD.");
  if (from && through && from > through) return fail(400, "La fecha inicial no puede superar la fecha final.");
  const conditions = [];
  const values = [];
  if (type) { conditions.push("event_type = ?"); values.push(type); }
  if (username) { conditions.push("instr(lower(actor_username), lower(?)) > 0"); values.push(username); }
  if (from) { conditions.push("created_at >= ?"); values.push(`${from}T00:00:00.000Z`); }
  if (through) {
    const end = new Date(`${through}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    conditions.push("created_at < ?");
    values.push(end.toISOString());
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const total = Number((await env.DB.prepare(`SELECT COUNT(*) AS count FROM audit_events ${where}`).bind(...values).first())?.count ?? 0);
  const perPage = 25;
  const pages = Math.max(1, Math.ceil(total / perPage));
  const pageRaw = Number.parseInt(params.get("page") ?? "1", 10);
  if (!Number.isSafeInteger(pageRaw) || pageRaw < 1) return fail(400, "La página no es válida.");
  const page = Math.min(pageRaw, pages);
  const { results } = await env.DB.prepare(
    `SELECT id, event_type, actor_username, actor_role, target_id, details_json, client_ip, created_at FROM audit_events ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
  ).bind(...values, perPage, (page - 1) * perPage).all();
  const { results: types } = await env.DB.prepare("SELECT DISTINCT event_type FROM audit_events ORDER BY event_type").all();
  return json({
    results: (results ?? []).map((event) => {
      let details = {};
      try { details = JSON.parse(event.details_json); } catch { details = { error: "Detalle inválido" }; }
      return { ...event, details };
    }),
    types: (types ?? []).map((item) => item.event_type),
    page,
    pages,
    total,
  });
}

export async function handleAdminRoute(request, env, actor) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/api/admin/")) return null;
  if (actor.role !== "Administrador") return fail(403, "Solo administración puede acceder a estas funciones.");
  const method = request.method.toUpperCase();
  const auditResult = await auditRoute(request, env, method, path);
  if (auditResult) return auditResult;
  const users = await usersRoute(request, env, actor, method, path);
  if (users) return users;
  const articles = await lookupRoute(request, env, actor, method, path, "articles");
  if (articles) return articles;
  const ranges = await lookupRoute(request, env, actor, method, path, "ranges");
  if (ranges) return ranges;
  const products = await productsRoute(request, env, actor, method, path);
  if (products) return products;
  return await synonymsRoute(request, env, actor, method, path) ?? fail(404, "Ruta de administración no implementada.");
}

export const __adminTest = { passwordHash, integer };
