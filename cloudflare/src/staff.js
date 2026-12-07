import { recordAudit } from "./audit.js";
import { createPasswordSalt, derivePassword, equalHex } from "./passwords.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, detail) => json({ detalle: detail }, status);
const MAX_USERNAME = 100;
const MAX_DISPLAY_NAME = 300;

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    throw new Error("El cuerpo JSON no es válido.");
  }
}

function isObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function normalizeText(value, label, maximum) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maximum) {
    throw new Error(`${label} es obligatorio y no puede superar ${maximum} caracteres.`);
  }
  return value.trim();
}

function levenshtein(left, right) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    let diagonal = previous[0];
    previous[0] = row;
    for (let column = 1; column <= right.length; column += 1) {
      const above = previous[column];
      previous[column] = Math.min(
        previous[column] + 1,
        previous[column - 1] + 1,
        diagonal + (left[row - 1] === right[column - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[right.length];
}

function validatePassword(password, username, displayName) {
  if (typeof password !== "string" || password.length > 1024) throw new Error("La contraseña no es válida.");
  if (password.length < 8) throw new Error("La contraseña debe tener al menos 8 caracteres.");
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    throw new Error("La contraseña debe incluir mayúscula, minúscula, número y símbolo.");
  }
  const candidate = password.toLocaleLowerCase();
  const attributes = [username, ...displayName.toLocaleLowerCase().split(/\s+/)]
    .map((value) => String(value ?? "").toLocaleLowerCase())
    .filter((value) => value.length > 2);
  for (const attribute of attributes) {
    const ratio = 1 - levenshtein(candidate, attribute) / Math.max(candidate.length, attribute.length);
    if (ratio >= 0.7) throw new Error("La contraseña es demasiado similar al usuario o nombre.");
  }
}

function normalizeActive(value) {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  throw new Error("El estado activo debe ser verdadero o falso.");
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function publicStaff(record) {
  return {
    id: record.id,
    username: record.username,
    display_name: record.display_name,
    role: record.role,
    active: record.active,
    created_at: record.created_at,
  };
}

async function listStaff(request, env) {
  const url = new URL(request.url);
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, MAX_USERNAME);
  const role = url.searchParams.get("role") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (role && !["admin", "cashier"].includes(role)) return fail(400, "El rol no es válido.");
  if (state && !["active", "inactive"].includes(state)) return fail(400, "El estado no es válido.");
  const page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get("page") ?? "1", 10) || 1));
  const filters = [];
  const values = [];
  if (query) {
    const pattern = `%${escapeLike(query)}%`;
    filters.push("(username LIKE ? ESCAPE '\\' COLLATE NOCASE OR display_name LIKE ? ESCAPE '\\' COLLATE NOCASE)");
    values.push(pattern, pattern);
  }
  if (role) {
    filters.push("role = ?");
    values.push(role);
  }
  if (state) {
    filters.push("active = ?");
    values.push(state === "active" ? 1 : 0);
  }
  const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
  const total = await env.DB.prepare(`SELECT COUNT(*) AS count FROM staff ${where}`).bind(...values).first();
  const { results } = await env.DB.prepare(
    `SELECT id, username, display_name, role, active, created_at FROM staff ${where} ORDER BY username COLLATE NOCASE LIMIT 15 OFFSET ?`,
  ).bind(...values, (page - 1) * 15).all();
  return json({ results: (results ?? []).map(publicStaff), page, pages: Math.max(1, Math.ceil((total?.count ?? 0) / 15)), total: total?.count ?? 0 });
}

async function createStaff(request, env, actor) {
  let body;
  try { body = await readJson(request); } catch (error) { return fail(400, error.message); }
  if (!isObject(body)) return fail(400, "La cuenta no es válida.");
  let username;
  let displayName;
  try {
    username = normalizeText(body.username, "El nombre de usuario", MAX_USERNAME);
    displayName = normalizeText(body.display_name, "El nombre", MAX_DISPLAY_NAME);
    if (!["admin", "cashier"].includes(body.role)) throw new Error("El rol debe ser admin o cashier.");
    if (body.password !== body.confirm_password) throw new Error("Las contraseñas no coinciden.");
    validatePassword(body.password, username, displayName);
  } catch (error) {
    return fail(400, error.message);
  }
  const salt = createPasswordSalt();
  const hash = await derivePassword(body.password, salt);
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(id, username, displayName, body.role, salt, hash).run();
  } catch (error) {
    if (String(error?.message).includes("UNIQUE")) return fail(409, "Ya existe una cuenta con ese nombre de usuario.");
    throw error;
  }
  const staff = { id, username, display_name: displayName, role: body.role, active: 1 };
  await recordAudit(env.DB, request, actor, "usuario_creado", id, {
    nuevo_usuario_id: id,
    username_creado: username,
    rol: body.role,
  });
  return json({ user: staff }, 201);
}

async function activeAdminCount(db, exceptId) {
  const result = await db.prepare(
    "SELECT COUNT(*) AS count FROM staff WHERE role = 'admin' AND active = 1 AND id != ?",
  ).bind(exceptId).first();
  return result?.count ?? 0;
}

async function updateStaff(request, env, actor, targetId, patch = null) {
  let body = patch;
  if (body == null) {
    try { body = await readJson(request); } catch (error) { return fail(400, error.message); }
  }
  if (!isObject(body)) return fail(400, "La edición de la cuenta no es válida.");
  const current = await env.DB.prepare(
    "SELECT id, username, display_name, role, active, created_at FROM staff WHERE id = ?",
  ).bind(targetId).first();
  if (!current) return fail(404, "Cuenta de personal no encontrada.");
  let displayName = current.display_name;
  let role = current.role;
  let active = current.active;
  try {
    if (Object.hasOwn(body, "display_name")) displayName = normalizeText(body.display_name, "El nombre", MAX_DISPLAY_NAME);
    if (Object.hasOwn(body, "role")) {
      if (!["admin", "cashier"].includes(body.role)) throw new Error("El rol debe ser admin o cashier.");
      role = body.role;
    }
    if (Object.hasOwn(body, "active")) active = normalizeActive(body.active);
  } catch (error) {
    return fail(400, error.message);
  }
  if (current.id === actor.id && (role !== "admin" || active !== 1)) {
    return fail(400, "No puedes desactivar ni quitarte tu propio rol de administrador.");
  }
  if (current.role === "admin" && current.active === 1 && (role !== "admin" || active !== 1)
      && (await activeAdminCount(env.DB, targetId)) === 0) {
    return fail(409, "No se puede desactivar ni degradar al único administrador activo.");
  }
  try {
    const statements = [
      env.DB.prepare("UPDATE staff SET display_name = ?, role = ?, active = ? WHERE id = ?")
        .bind(displayName, role, active, targetId),
    ];
    if (current.active === 1 && active === 0) {
      statements.push(env.DB.prepare("DELETE FROM sessions WHERE staff_id = ?").bind(targetId));
    }
    await env.DB.batch(statements);
  } catch (error) {
    if (String(error?.message).includes("last_active_admin")) return fail(409, "No se puede desactivar ni degradar al único administrador activo.");
    throw error;
  }
  const updated = { ...current, display_name: displayName, role, active };
  await recordAudit(env.DB, request, actor, "usuario_editado", targetId, {
    usuario_editado_id: targetId,
    username: current.username,
    rol: role,
    activo: active === 1,
  });
  return json({ user: publicStaff(updated) });
}

async function toggleStaff(request, env, actor, targetId) {
  const current = await env.DB.prepare(
    "SELECT id, username, display_name, role, active, created_at FROM staff WHERE id = ?",
  ).bind(targetId).first();
  if (!current) return fail(404, "Cuenta de personal no encontrada.");
  const desired = current.active ? 0 : 1;
  if (current.id === actor.id && desired === 0) return fail(400, "No puedes desactivar tu propia cuenta.");
  if (current.role === "admin" && current.active === 1 && desired === 0
      && (await activeAdminCount(env.DB, targetId)) === 0) {
    return fail(409, "No puedes desactivar al único administrador activo del sistema.");
  }
  try {
    const statements = [
      env.DB.prepare("UPDATE staff SET active = ? WHERE id = ?").bind(desired, targetId),
    ];
    if (desired === 0) statements.push(env.DB.prepare("DELETE FROM sessions WHERE staff_id = ?").bind(targetId));
    await env.DB.batch(statements);
  } catch (error) {
    if (String(error?.message).includes("last_active_admin")) return fail(409, "No puedes desactivar al único administrador activo del sistema.");
    throw error;
  }
  await recordAudit(env.DB, request, actor, `usuario_${desired ? "activado" : "desactivado"}`, targetId, {
    usuario_afectado: current.username,
    activo: Boolean(desired),
  });
  return json({ user: publicStaff({ ...current, active: desired }) });
}

async function deleteStaff(request, env, actor, targetId) {
  if (actor.id === targetId) return fail(400, "No puedes eliminar tu propia cuenta.");
  const target = await env.DB.prepare("SELECT id, username FROM staff WHERE id = ?").bind(targetId).first();
  if (!target) return fail(404, "Cuenta de personal no encontrada.");
  try {
    await env.DB.prepare("DELETE FROM staff WHERE id = ?").bind(targetId).run();
  } catch (error) {
    if (String(error?.message).includes("FOREIGN KEY")) {
      return fail(409, `No se puede eliminar a ${target.username} porque tiene ventas o historial asociado. Desactiva su cuenta.`);
    }
    throw error;
  }
  await recordAudit(env.DB, request, actor, "usuario_eliminado", targetId, {
    usuario_eliminado: target.username,
    usuario_id: targetId,
  });
  return json({ id: targetId, deleted: true });
}

async function resetPassword(request, env, actor, targetId) {
  let body;
  try { body = await readJson(request); } catch (error) { return fail(400, error.message); }
  if (!isObject(body)) return fail(400, "La solicitud de cambio de contraseña no es válida.");
  const target = await env.DB.prepare("SELECT id, username, display_name FROM staff WHERE id = ?").bind(targetId).first();
  if (!target) return fail(404, "Cuenta de personal no encontrada.");
  try {
    if (body.password !== body.confirm_password) throw new Error("Las contraseñas no coinciden.");
    validatePassword(body.password, target.username, target.display_name);
  } catch (error) {
    return fail(400, error.message);
  }
  const salt = createPasswordSalt();
  const hash = await derivePassword(body.password, salt);
  await env.DB.batch([
    env.DB.prepare("UPDATE staff SET password_salt = ?, password_hash = ? WHERE id = ?").bind(salt, hash, targetId),
    env.DB.prepare("DELETE FROM sessions WHERE staff_id = ?").bind(targetId),
  ]);
  await recordAudit(env.DB, request, actor, "password_reseteada", targetId, {
    usuario_afectado: target.username,
  });
  return json({ id: targetId, password_reset: true });
}

async function changeOwnPassword(request, env, actor) {
  if (actor.role !== "admin") return fail(403, "Solo administración puede cambiar su contraseña.");
  let body;
  try { body = await readJson(request); } catch (error) { return fail(400, error.message); }
  if (!isObject(body) || typeof body.current_password !== "string") {
    return fail(400, "La contraseña actual y la nueva contraseña son obligatorias.");
  }
  const target = await env.DB.prepare(
    "SELECT id, username, display_name, password_salt, password_hash FROM staff WHERE id = ? AND active = 1",
  ).bind(actor.id).first();
  if (!target || !equalHex(await derivePassword(body.current_password, target.password_salt), target.password_hash)) {
    return fail(400, "La contraseña actual es incorrecta.");
  }
  try {
    if (body.password !== body.confirm_password) throw new Error("Las contraseñas no coinciden.");
    validatePassword(body.password, target.username, target.display_name);
  } catch (error) {
    return fail(400, error.message);
  }
  const salt = createPasswordSalt();
  const hash = await derivePassword(body.password, salt);
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{32,})$/)?.[1];
  if (!token) return fail(401, "Debes iniciar sesión para continuar.");
  const tokenHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
    .then((bytes) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join(""));
  await env.DB.batch([
    env.DB.prepare("UPDATE staff SET password_salt = ?, password_hash = ? WHERE id = ?").bind(salt, hash, actor.id),
    env.DB.prepare("DELETE FROM sessions WHERE staff_id = ? AND token_hash != ?").bind(actor.id, tokenHash),
  ]);
  await recordAudit(env.DB, request, actor, "password_cambiada", actor.id, {
    mensaje: "Cambio voluntario de contraseña propia",
  });
  return json({ password_changed: true });
}

export async function handleStaffRoute(request, env, actor) {
  const path = new URL(request.url).pathname;
  const method = request.method;
  if (path === "/api/auth/password") {
    if (actor.role !== "admin") return fail(403, "Solo administración puede cambiar su contraseña.");
    if (method !== "POST") return fail(405, "Método no permitido.");
    return changeOwnPassword(request, env, actor);
  }
  const match = path.match(/^\/api\/staff(?:\/([^/]+))?(?:\/(toggle-active|reset-password))?$/);
  if (!match) return null;
  if (actor.role !== "admin") return fail(403, "Solo administración puede gestionar cuentas de personal.");
  const targetId = match[1] ? decodeURIComponent(match[1]) : null;
  const action = match[2] ?? null;
  if (!targetId && method === "GET") return listStaff(request, env);
  if (!targetId && method === "POST") return createStaff(request, env, actor);
  if (targetId && action === "toggle-active" && method === "POST") return toggleStaff(request, env, actor, targetId);
  if (targetId && action === "reset-password" && method === "POST") return resetPassword(request, env, actor, targetId);
  if (targetId && !action && method === "PATCH") return updateStaff(request, env, actor, targetId);
  if (targetId && !action && method === "DELETE") return deleteStaff(request, env, actor, targetId);
  return fail(405, "Método no permitido.");
}

export const __staffTest = { validatePassword, normalizeActive, publicStaff };
