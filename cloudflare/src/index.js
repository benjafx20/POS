import { handleAdminRoute } from './admin.js';
import {
  HttpError, asociarCodigo, boletaDe, buscarArticulos, buscarProductos, confirmarLista, crearLista, editarLista, generarTicket,
  guardarLista, listaDelVendedor, listasGuardadas, sembrarListasEscolares, reutilizarLista, serializarLista, sincronizarStockPos, validarMetadatos,
} from './listas.js';
import { LectorError, MAX_ARCHIVOS, MAX_BYTES, MAX_BYTES_TOTALES, detectarMime, extraerLineas } from './lector.js';
import { MAX_IMAGE_BYTES, detectImageType, normalizeText, parseListLine } from './utils.js';
import { passwordMatches } from './passwords.js';

const MAX_LINES = 100;
const COOKIE_SESSION = 'sessionid';
const COOKIE_CSRF = 'csrftoken';
const DAY_MS = 24 * 60 * 60 * 1000;
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "form-action 'self'",
  "script-src 'self' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
].join('; ');

const json = (body, status = 200, headers = {}) => {
  const responseHeaders = new Headers(headers);
  if (!responseHeaders.has('content-type')) responseHeaders.set('content-type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
};
const fail = (detalle, status) => json({ detalle }, status);
const nowIso = () => new Date().toISOString();
const randomHex = (length = 32) => {
  const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil(length / 2)));
  return [...bytes].map((v) => v.toString(16).padStart(2, '0')).join('').slice(0, length);
};
const sha256 = async (value) => {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((v) => v.toString(16).padStart(2, '0')).join('');
};
const safeDecode = (value) => { try { return decodeURIComponent(value); } catch { return value; } };
// headers.get('cookie') devuelve null (no undefined) cuando no hay cookies: un valor por defecto no basta.
const parseCookies = (header) => Object.fromEntries(String(header ?? '').split(';').map((part) => {
  const i = part.indexOf('=');
  return i < 0 ? ['', ''] : [part.slice(0, i).trim(), safeDecode(part.slice(i + 1).trim())];
}).filter(([key]) => key));
const cookie = (request, name, value, maxAge) => {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`;
};
const cookieHeaders = (entries) => {
  const headers = new Headers();
  for (const value of entries) headers.append('set-cookie', value);
  return headers;
};
const bodyJson = async (request) => {
  try { return await request.json(); } catch { return null; }
};
const text = (value, max = 200) => String(value ?? '').trim().slice(0, max);

function logoutCsrfMatches(request, session) {
  const header = request.headers.get('x-csrftoken') || '';
  const cookieValue = parseCookies(request.headers.get('cookie'))[COOKIE_CSRF] || '';
  return Boolean(header && header === cookieValue && (!session || header === session.csrf_token));
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function similarity(a, b) {
  const left = normalizeText(a);
  const right = normalizeText(b);
  if (!left || !right) return 0;
  const rows = Array.from({ length: left.length + 1 }, (_, i) => i);
  let prev = rows;
  for (let i = 1; i <= right.length; i++) {
    const curr = [i];
    for (let j = 1; j <= left.length; j++) {
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + (left[j - 1] === right[i - 1] ? 0 : 1));
    }
    prev = curr;
  }
  return 1 - prev[left.length] / Math.max(left.length, right.length);
}

function matchArticle(description, articles, aliases) {
  const normalized = normalizeText(description);
  const alias = aliases.find((item) => item.texto === normalized);
  if (alias) return { id: alias.articulo_id, state: 'RECONOCIDO', score: 1 };
  const scored = articles.map((item) => ({ ...item, score: similarity(description, item.nombre) }))
    .sort((a, b) => b.score - a.score);
  const best = scored[0];
  if (!best || best.score < 0.4) return { id: null, state: 'NO_ENCONTRADO', score: 0 };
  return { id: best.id, state: best.score < 0.65 ? 'DUDOSO' : 'RECONOCIDO', score: best.score };
}

async function getSession(request, env) {
  const token = parseCookies(request.headers.get('cookie'))[COOKIE_SESSION];
  if (!token) return null;
  const tokenHash = await sha256(token);
  const session = await env.DB.prepare(`
    SELECT s.token_hash, s.csrf_token, u.id, u.username, u.role
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1
  `).bind(tokenHash, nowIso()).first();
  return session || null;
}

function csrfMatches(request, session) {
  const header = request.headers.get('x-csrftoken') || '';
  const cookieValue = parseCookies(request.headers.get('cookie'))[COOKIE_CSRF] || '';
  return Boolean(session && header && header === cookieValue && header === session.csrf_token);
}

async function requireRole(request, env, roles) {
  const session = await getSession(request, env);
  if (!session) return { error: fail('No autenticado', 401) };
  if (request.method !== 'GET' && !csrfMatches(request, session)) return { error: fail('CSRF inválido', 403) };
  const allowed = roles.includes(session.role) ||
    (session.role === 'Administrador' && roles.includes('Vendedor'));
  if (!allowed) return { error: fail('No autorizado', 403) };
  return { session };
}

async function csrf(request) {
  const value = randomHex(48);
  return json({ detalle: 'ok' }, 200, cookieHeaders([cookie(request, COOKIE_CSRF, value, DAY_MS)]));
}

async function enter(request, env) {
  const data = await bodyJson(request);
  if (!data || typeof data !== 'object' || !data.usuario || data.clave === undefined) return fail('Datos inválidos', 400);
  const username = text(data.usuario, 150);
  const key = `${username.toLowerCase()}:${request.headers.get('cf-connecting-ip') || 'unknown'}`;
  const attempt = await env.DB.prepare('SELECT attempts, updated_at FROM login_attempts WHERE attempt_key = ?').bind(key).first();
  if (attempt && Date.now() - Date.parse(attempt.updated_at) < 15 * 60 * 1000 && attempt.attempts >= 5) {
    return fail('Demasiados intentos. Espere unos minutos.', 429);
  }
  const user = await env.DB.prepare('SELECT id, username, password_hash, role FROM users WHERE username = ? COLLATE NOCASE AND active = 1')
    .bind(username).first();
  if (!user || !(await passwordMatches(String(data.clave), user.password_hash))) {
    await env.DB.prepare(`
      INSERT INTO login_attempts(attempt_key, attempts, updated_at) VALUES(?, 1, ?)
      ON CONFLICT(attempt_key) DO UPDATE SET
        attempts = CASE WHEN julianday(excluded.updated_at) - julianday(login_attempts.updated_at) > (15.0 / 1440)
          THEN 1 ELSE login_attempts.attempts + 1 END,
        updated_at = excluded.updated_at
    `).bind(key, nowIso()).run();
    await recordAudit(env, request, {
      id: null,
      username,
      role: '',
    }, 'login_fallido', null, { usuario_intentado: username });
    return fail('Usuario o contraseña incorrectos', 401);
  }
  await env.DB.prepare('DELETE FROM login_attempts WHERE attempt_key = ?').bind(key).run();
  const token = randomHex(64);
  const csrfToken = randomHex(48);
  const expires = new Date(Date.now() + 14 * DAY_MS).toISOString();
  await env.DB.prepare('INSERT INTO sessions(token_hash, user_id, csrf_token, expires_at) VALUES(?, ?, ?, ?)')
    .bind(await sha256(token), user.id, csrfToken, expires).run();
  await recordAudit(env, request, user, 'login', user.id, {});
  return json({ usuario: user.username, rol: user.role }, 200, cookieHeaders([
    cookie(request, COOKIE_SESSION, token, 14 * 24 * 60 * 60),
    cookie(request, COOKIE_CSRF, csrfToken, 14 * 24 * 60 * 60),
  ]));
}

async function logout(request, env) {
  const session = await getSession(request, env);
  if (request.method !== 'GET' && !logoutCsrfMatches(request, session)) return fail('CSRF inválido', 403);
  if (session) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(session.token_hash).run();
    await recordAudit(env, request, session, 'logout', session.id, {});
  }
  return json({ detalle: 'ok' }, 200, cookieHeaders([
    cookie(request, COOKIE_SESSION, '', 0), cookie(request, COOKIE_CSRF, '', 0),
  ]));
}

async function recordAudit(env, request, actor, eventType, targetId, details) {
  try {
    await env.DB.prepare(
      'INSERT INTO audit_events(event_type, actor_id, actor_username, actor_role, target_id, details_json, client_ip, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      eventType,
      actor?.id ?? null,
      actor?.username || 'desconocido',
      actor?.role || '',
      targetId == null ? null : String(targetId),
      JSON.stringify(details || {}),
      request.headers.get('cf-connecting-ip'),
      nowIso(),
    ).run();
  } catch (error) {
    console.error('Analyzer audit write failed', error);
  }
}



async function listOwner(env, listId, userId) {
  return env.DB.prepare('SELECT id, estado FROM listas WHERE id = ? AND vendedor_id = ?').bind(listId, userId).first();
}





/** Convierte los HttpError del dominio en respuestas JSON {detalle, ...}. */
async function conErrores(accion) {
  try { return await accion(); } catch (error) {
    if (error instanceof HttpError) return json({ detalle: error.detalle, ...error.extra }, error.status);
    throw error;
  }
}
const METADATOS = ['nombre', 'categoria', 'colegio', 'curso', 'anio_escolar'];

async function scanList(request, env, user) {
  return conErrores(async () => {
    let form;
    try { form = await request.formData(); } catch { throw new HttpError(400, 'Selecciona al menos una foto o un PDF'); }
    const metadatos = validarMetadatos(Object.fromEntries(METADATOS.map((clave) => [clave, form.get(clave)])));
    if (!await env.DB.prepare('SELECT 1 FROM producto LIMIT 1').first()) {
      throw new HttpError(409, 'El catálogo está vacío. Impórtalo con scripts/import-catalog.mjs antes de escanear listas.');
    }
    const archivos = form.getAll('archivos').filter((f) => typeof f !== 'string');
    const lista = archivos.length ? archivos : form.getAll('imagen').filter((f) => typeof f !== 'string');
    if (!lista.length) throw new HttpError(400, 'Selecciona al menos una foto o un PDF');
    if (lista.length > MAX_ARCHIVOS) throw new HttpError(400, `Puedes enviar hasta ${MAX_ARCHIVOS} archivos a la vez`);
    if (lista.some((a) => a.size > MAX_BYTES)) throw new HttpError(413, 'Cada archivo debe pesar como máximo 5 MB');
    if (lista.reduce((suma, a) => suma + a.size, 0) > MAX_BYTES_TOTALES) throw new HttpError(413, 'El total de los archivos supera los 12 MB');
    const entradas = [];
    for (const archivo of lista) {
      const bytes = new Uint8Array(await archivo.arrayBuffer());
      const mime = detectarMime(bytes);
      if (!mime) throw new HttpError(400, 'Solo se permiten fotos JPEG, PNG, WebP o archivos PDF válidos');
      entradas.push({ mime, bytes });
    }
    let lineas;
    try { lineas = await extraerLineas(env, entradas); } catch (error) {
      if (error instanceof LectorError) throw new HttpError(503, error.message, { alternativa: 'manual' });
      throw error;
    }
    const listaId = await crearLista(env, user.id, lineas, 'FOTO', metadatos);
    await recordAudit(env, request, user, 'lista_escaneada', listaId, { archivos: entradas.length, lineas: lineas.length });
    return json(await serializarLista(env, listaId), 201);
  });
}

async function manualList(request, env, user) {
  return conErrores(async () => {
    const data = await bodyJson(request);
    if (!data || typeof data !== 'object' || !Array.isArray(data.lineas)) throw new HttpError(400, 'Datos inválidos');
    const metadatos = validarMetadatos(data);
    const listaId = await crearLista(env, user.id, data.lineas.map(String), 'MANUAL', metadatos);
    await recordAudit(env, request, user, 'lista_manual', listaId, { lineas: data.lineas.length });
    return json(await serializarLista(env, listaId), 201);
  });
}

const searchArticles = async (request, env) => json({ resultados: await buscarArticulos(env, new URL(request.url).searchParams.get('q')) });
const searchProducts = (request, env) => conErrores(async () => json({
  resultados: await buscarProductos(env, new URL(request.url).searchParams.get('q')),
}));

async function ownedList(env, listId, user) {
  if (!await listaDelVendedor(env, listId, user.id)) throw new HttpError(404, 'Lista no encontrada');
}
const listDetail = (env, listId, user) => conErrores(async () => { await ownedList(env, listId, user); return json(await serializarLista(env, listId)); });

async function editList(request, env, listId, user) {
  return conErrores(async () => {
    await ownedList(env, listId, user);
    const data = await bodyJson(request);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Datos inválidos');
    await editarLista(env, listId, data);
    return json(await serializarLista(env, listId));
  });
}

async function confirmList(request, env, listId, user) {
  return conErrores(async () => {
    await ownedList(env, listId, user);
    const data = await bodyJson(request) ?? {};
    if (typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Datos inválidos');
    await confirmarLista(env, listId, data);
    await recordAudit(env, request, user, 'lista_confirmada', listId, {});
    return json(await serializarLista(env, listId));
  });
}

async function savedLists(request, env, user) {
  try { await sembrarListasEscolares(env, user.id); } catch (error) { console.error('No se pudieron precargar las listas escolares', error); }
  return json({ resultados: await listasGuardadas(env, new URL(request.url).searchParams.get('q')) });
}
async function saveList(request, env, listId, user) {
  return conErrores(async () => {
    const data = await bodyJson(request);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Datos inválidos');
    const metadatos = validarMetadatos(data);
    await guardarLista(env, listId, user.id, metadatos);
    await recordAudit(env, request, user, 'lista_guardada', listId, {});
    return json(await serializarLista(env, listId));
  });
}
async function useSavedList(request, env, listId, user) {
  return conErrores(async () => {
    let newId;
    try { newId = await reutilizarLista(env, listId, user.id); } catch (error) {
      if (error instanceof HttpError) throw new HttpError(404, 'Lista guardada no encontrada');
      throw error;
    }
    await recordAudit(env, request, user, 'lista_reutilizada', newId, { origen: listId });
    return json(await serializarLista(env, newId), 201);
  });
}

async function associateCode(request, env, productId, user) {
  return conErrores(async () => {
    const data = await bodyJson(request);
    const result = await asociarCodigo(env, productId, data?.codigo);
    if (result.nuevo) await recordAudit(env, request, user, 'codigo_asociado', productId, { sku: result.sku, codigo: result.codigo });
    return json(result.producto);
  });
}

async function makeTicket(request, env, listId, user) {
  return conErrores(async () => {
    const data = await bodyJson(request);
    const { ordenId } = await generarTicket(env, user.id, listId, data?.referencia ?? '');
    const boleta = await boletaDe(env, { ordenId });
    await recordAudit(env, request, user, 'ticket_generado', boleta.numero_ticket, { total: boleta.total });
    return json(boleta);
  });
}

const orderReceipt = (env, ticket, user) => conErrores(async () => json(await boletaDe(env, { ticket, vendedorId: user.id })));

async function orderDetail(env, ticket, user) {
  const order = await env.DB.prepare('SELECT id, numero_ticket, estado, total FROM ordenes WHERE numero_ticket = ? AND vendedor_id = ?').bind(ticket, user.id).first();
  if (!order) return fail('Ticket no encontrado', 404);
  const items = await env.DB.prepare(`
    SELECT p.nombre AS producto, d.cantidad, d.precio_unitario
    FROM detalle_orden d JOIN producto p ON p.id = d.producto_id
    WHERE d.orden_id = ? ORDER BY d.id
  `).bind(order.id).all();
  return json({ numero_ticket: order.numero_ticket, estado: order.estado, total: order.total, items: items.results || [] });
}


function integrationAuthorized(request, env) {
  const expected = env.POS_INTEGRATION_TOKEN;
  const actual = request.headers.get('authorization') || '';
  if (!expected) return null;
  const candidate = `Bearer ${expected}`;
  if (actual.length !== candidate.length) return false;
  let difference = 0;
  for (let i = 0; i < actual.length; i++) difference |= actual.charCodeAt(i) ^ candidate.charCodeAt(i);
  return difference === 0;
}

async function integrationTicket(request, env, ticket, markSold = false) {
  const authorized = integrationAuthorized(request, env);
  if (authorized === null) return fail('La integración con el POS no está configurada.', 503);
  if (!authorized) return fail('No autorizado.', 401);
  if (!markSold) {
    const order = await env.DB.prepare('SELECT id, numero_ticket, estado, total, creada_en FROM ordenes WHERE numero_ticket = ?').bind(ticket).first();
    if (!order) return fail('Ticket no encontrado.', 404);
    if (order.estado !== 'PENDIENTE') return fail(`El ticket está ${order.estado.toLowerCase()}.`, 409);
    const items = await env.DB.prepare(`
      SELECT p.sku, p.codigo_barras, p.nombre, d.cantidad, d.precio_unitario
      FROM detalle_orden d JOIN producto p ON p.id = d.producto_id
      WHERE d.orden_id = ? ORDER BY d.id
    `).bind(order.id).all();
    return json({
      numero_ticket: order.numero_ticket, estado: order.estado, creada_en: order.creada_en,
      total_cotizado: order.total,
      items: (items.results || []).map((item) => ({
        sku: item.sku, codigo_barras: item.codigo_barras, nombre: item.nombre,
        cantidad: item.cantidad, precio_cotizado: item.precio_unitario,
      })),
    });
  }
  const data = await bodyJson(request);
  const saleId = data?.venta_id;
  if (typeof saleId === 'boolean' || !/^[1-9]\d*$/.test(String(saleId ?? ''))) return fail('Identificador de venta inválido.', 400);
  const order = await env.DB.prepare('SELECT id, numero_ticket, estado, pos_venta_id FROM ordenes WHERE numero_ticket = ?').bind(ticket).first();
  if (!order) return fail('Ticket no encontrado.', 404);
  if (order.estado === 'PAGADA') {
    if (order.pos_venta_id === String(saleId)) return json({ numero_ticket: order.numero_ticket, estado: order.estado, venta_id: order.pos_venta_id });
    return fail('El ticket ya fue utilizado.', 409);
  }
  if (order.estado !== 'PENDIENTE') return fail(`El ticket está ${order.estado.toLowerCase()}.`, 409);
  const result = await env.DB.prepare(`
    UPDATE ordenes SET estado = 'PAGADA', pos_venta_id = ?, pagada_en = ?
    WHERE numero_ticket = ? AND estado = 'PENDIENTE'
  `).bind(String(saleId), nowIso(), ticket).run();
  if (!result.meta?.changes) {
    const current = await env.DB.prepare('SELECT estado, pos_venta_id FROM ordenes WHERE numero_ticket = ?').bind(ticket).first();
    if (current?.estado === 'PAGADA' && current.pos_venta_id === String(saleId)) {
      return json({ numero_ticket: ticket, estado: current.estado, venta_id: current.pos_venta_id });
    }
    return fail('El ticket ya fue utilizado.', 409);
  }
  return json({ numero_ticket: ticket, estado: 'PAGADA', venta_id: String(saleId) });
}

async function dispatch(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  if (method === 'GET' && path === '/health/') {
    try {
      await env.DB.prepare('SELECT 1').first();
      return json({ ok: true });
    } catch {
      return json({ ok: false }, 503);
    }
  }
  if (method === 'OPTIONS') return new Response(null, { status: 204 });
  if (method === 'GET' && path === '/api/auth/csrf/') return csrf(request);
  if (method === 'POST' && path === '/api/auth/entrar/') {
    const value = parseCookies(request.headers.get('cookie'))[COOKIE_CSRF];
    if (!value || request.headers.get('x-csrftoken') !== value) return fail('CSRF inválido', 403);
    return enter(request, env);
  }
  if (method === 'POST' && path === '/api/auth/salir/') return logout(request, env);
  if (method === 'GET' && path === '/api/auth/yo/') {
    const session = await getSession(request, env);
    return session ? json({ usuario: session.username, rol: session.role }) : fail('No autenticado', 401);
  }
  let access;
  if (path === '/api/listas/escanear/' && method === 'POST') {
    access = await requireRole(request, env, ['Vendedor']);
    return access.error || scanList(request, env, access.session);
  }
  if (path === '/api/listas/manual/' && method === 'POST') {
    access = await requireRole(request, env, ['Vendedor']);
    return access.error || manualList(request, env, access.session);
  }
  if (path === '/api/listas/buscar/' && method === 'GET') {
    access = await requireRole(request, env, ['Vendedor']);
    return access.error || searchArticles(request, env);
  }
  if (path === '/api/listas/productos/' && method === 'GET') {
    access = await requireRole(request, env, ['Vendedor']);
    return access.error || searchProducts(request, env);
  }
  const codeMatch = path.match(/^\/api\/listas\/productos\/(\d+)\/codigo\/$/);
  if (codeMatch && method === 'POST') {
    access = await requireRole(request, env, ['Vendedor']);
    return access.error || associateCode(request, env, Number(codeMatch[1]), access.session);
  }
  if (path === '/api/listas/guardadas/' && method === 'GET') {
    access = await requireRole(request, env, ['Vendedor']);
    return access.error || savedLists(request, env, access.session);
  }
  const saveMatch = path.match(/^\/api\/listas\/(\d+)\/guardar\/$/);
  if (saveMatch && method === 'POST') {
    access = await requireRole(request, env, ['Vendedor']);
    return access.error || saveList(request, env, Number(saveMatch[1]), access.session);
  }
  const useMatch = path.match(/^\/api\/listas\/guardadas\/(\d+)\/usar\/$/);
  if (useMatch && method === 'POST') {
    access = await requireRole(request, env, ['Vendedor']);
    return access.error || useSavedList(request, env, Number(useMatch[1]), access.session);
  }
  const listMatch = path.match(/^\/api\/listas\/(\d+)\/(?:(confirmar|editar|boleta)\/)?$/);
  if (listMatch) {
    const listId = Number(listMatch[1]);
    const action = listMatch[2];
    if (method === 'GET' && !action) {
      access = await requireRole(request, env, ['Vendedor']);
      return access.error || listDetail(env, listId, access.session);
    }
    if (method === 'POST' && action) {
      access = await requireRole(request, env, ['Vendedor']);
      if (access.error) return access.error;
      if (action === 'confirmar') return confirmList(request, env, listId, access.session);
      if (action === 'editar') return editList(request, env, listId, access.session);
      return makeTicket(request, env, listId, access.session);
    }
  }
    const integrationMatch = path.match(/^\/api\/integracion\/ordenes\/([^/]+)\/(?:(vendida)\/)?$/);
  if (integrationMatch) {
    let ticket;
    try { ticket = decodeURIComponent(integrationMatch[1]); } catch { return fail('Ticket no encontrado.', 404); }
    if (method === 'GET' && !integrationMatch[2]) return integrationTicket(request, env, ticket);
    if (method === 'POST' && integrationMatch[2]) return integrationTicket(request, env, ticket, true);
  }
  if (path.startsWith('/api/admin/')) {   // antes estaba dentro del bloque de órdenes y nunca se alcanzaba
    access = await requireRole(request, env, ['Administrador']);
    return access.error || handleAdminRoute(request, env, access.session);
  }
  const orderMatch = path.match(/^\/api\/ordenes\/([^/]+)\/(?:(boleta)\/)?$/);
  if (orderMatch && method === 'GET') {   // el cobro lo hace el POS (por la API de integración); aquí solo se consulta el ticket propio
    let ticket;
    try { ticket = decodeURIComponent(orderMatch[1]); } catch { return fail('Ticket no encontrado', 404); }
    access = await requireRole(request, env, ['Vendedor']);
    if (access.error) return access.error;
    return orderMatch[2] ? orderReceipt(env, ticket, access.session) : orderDetail(env, ticket, access.session);
  }
  if (!path.startsWith('/api/')) {
    return env.ASSETS ? env.ASSETS.fetch(request) : fail('No encontrado', 404);
  }
  return fail('No encontrado', 404);
}

function withCors(response, request, env) {
  const allowed = String(env.ALLOWED_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
  const origin = request.headers.get('origin');
  if (!origin || !allowed.includes(origin)) return response;
  const headers = new Headers(response.headers);
  headers.set('access-control-allow-origin', origin);
  headers.set('access-control-allow-credentials', 'true');
  headers.set('access-control-allow-methods', 'GET, POST, PATCH, OPTIONS');
  headers.set('access-control-allow-headers', 'Content-Type, X-CSRFToken, Authorization');
  headers.append('vary', 'Origin');
  return new Response(response.body, { status: response.status, headers });
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  headers.set('content-security-policy', CONTENT_SECURITY_POLICY);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  headers.set('x-frame-options', 'DENY');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  async fetch(request, env) {
    try {
      return withSecurityHeaders(withCors(await dispatch(request, env), request, env));
    } catch (error) {
      console.error('Unhandled analyzer API error', error);
      return json({ detalle: 'Error interno del servidor' }, 500);
    }
  },
};

