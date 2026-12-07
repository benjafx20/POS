import { recordAudit } from "./audit.js";

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
const fail = (status, detail) => json({ detalle: detail }, status);
const IMAGE_LIMIT = 10 * 1024 * 1024;
const VIDEO_LIMIT = 50 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".ogg"]);
const CONTENT_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogg": "video/ogg",
};

function extension(filename) {
  return String(filename).toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? "";
}

function validSignature(bytes, ext) {
  const starts = (...values) => values.every((value, index) => bytes[index] === value);
  if ([".jpg", ".jpeg"].includes(ext)) return starts(0xff, 0xd8, 0xff);
  if (ext === ".png") return starts(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10);
  if (ext === ".webp") {
    return String.fromCharCode(...bytes.slice(0, 4)) === "RIFF"
      && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";
  }
  if (ext === ".gif") {
    const header = String.fromCharCode(...bytes.slice(0, 6));
    return header === "GIF87a" || header === "GIF89a";
  }
  if (ext === ".mp4") return String.fromCharCode(...bytes.slice(4, 8)) === "ftyp";
  if (ext === ".webm") return starts(0x1a, 0x45, 0xdf, 0xa3);
  if (ext === ".ogg") return String.fromCharCode(...bytes.slice(0, 4)) === "OggS";
  return false;
}

function positiveInteger(value, minimum, maximum, label) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${label} debe ser un entero entre ${minimum} y ${maximum}.`);
  }
  return number;
}

function normalizeFields(form) {
  const title = String(form.get("title") ?? "").trim();
  const subtitle = String(form.get("subtitle") ?? "").trim();
  const validity = String(form.get("validity") ?? "").trim();
  const fileType = String(form.get("file_type") ?? "");
  const active = form.get("active") === "on" ? 1 : 0;
  if (!title || title.length > 120) throw new Error("El título es obligatorio y no puede superar 120 caracteres.");
  if (subtitle.length > 200 || validity.length > 100) throw new Error("El subtítulo o la vigencia supera el límite permitido.");
  if (!["image", "video"].includes(fileType)) throw new Error("Selecciona imagen o video.");
  return {
    title,
    subtitle,
    validity,
    file_type: fileType,
    duration_seconds: positiveInteger(form.get("duration_seconds"), 1, 120, "La duración"),
    display_order: positiveInteger(form.get("display_order"), 0, 999, "El orden"),
    active,
  };
}

async function validateUpload(file, fileType) {
  if (!file || typeof file.arrayBuffer !== "function" || file.size === 0) return null;
  const ext = extension(file.name);
  const allowed = fileType === "image" ? IMAGE_EXTENSIONS : VIDEO_EXTENSIONS;
  const maxBytes = fileType === "image" ? IMAGE_LIMIT : VIDEO_LIMIT;
  if (!allowed.has(ext)) throw new Error(`La extensión no corresponde al tipo ${fileType === "image" ? "imagen" : "video"}.`);
  if (file.size > maxBytes) throw new Error(`El archivo supera el límite de ${fileType === "image" ? 10 : 50} MB.`);
  // Solo se leen los primeros bytes para validar la firma; el archivo completo se entrega a R2 como Blob (sin copiarlo a memoria).
  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  if (!validSignature(header, ext)) throw new Error("El contenido del archivo no coincide con su extensión.");
  return { file, ext, contentType: CONTENT_TYPES[ext] };
}

function publicPromotion(row) {
  return {
    id: row.id,
    title: row.title,
    subtitle: row.subtitle,
    validity: row.validity,
    file_type: row.file_type,
    url: `/media/${encodeURIComponent(row.object_key)}`,
    duration_seconds: row.duration_seconds,
    display_order: row.display_order,
    active: Boolean(row.active),
  };
}

async function listPromotions(env, activeOnly) {
  const { results } = await env.DB.prepare(
    `SELECT id, title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active FROM promotions ${activeOnly ? "WHERE active = 1" : ""} ORDER BY display_order, id`,
  ).all();
  return (results ?? []).map(publicPromotion);
}

async function savePromotion(request, env, actor, id) {
  if (!env.MEDIA) return fail(503, "El almacenamiento R2 de promociones no está configurado.");
  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > VIDEO_LIMIT + 100_000) return fail(413, "El archivo supera el tamaño máximo permitido.");
  let form;
  try { form = await request.formData(); } catch { return fail(400, "El formulario no es válido."); }
  let fields;
  try { fields = normalizeFields(form); } catch (error) { return fail(400, error.message); }
  const existing = id
    ? await env.DB.prepare("SELECT id, object_key FROM promotions WHERE id = ?").bind(id).first()
    : null;
  if (id && !existing) return fail(404, "Promoción no encontrada.");
  let upload;
  try { upload = await validateUpload(form.get("file"), fields.file_type); } catch (error) { return fail(400, error.message); }
  if (!existing && !upload) return fail(400, "Selecciona un archivo para la nueva promoción.");
  if (existing && upload && !env.MEDIA) return fail(503, "El almacenamiento R2 no está configurado.");
  if (existing && !upload) {
    const current = await env.DB.prepare("SELECT file_type FROM promotions WHERE id = ?").bind(id).first();
    if (current.file_type !== fields.file_type) return fail(400, "Debes subir un archivo compatible al cambiar imagen/video.");
  }

  const promotionId = id ?? crypto.randomUUID();
  const objectKey = upload
    ? `${promotionId}/${crypto.randomUUID().replaceAll("-", "")}${upload.ext}`
    : existing.object_key;
  if (upload) {
    await env.MEDIA.put(objectKey, upload.file, {
      httpMetadata: { contentType: upload.contentType },
    });
  }
  try {
    const values = [
      fields.title, fields.subtitle, fields.validity, fields.file_type, objectKey,
      fields.duration_seconds, fields.display_order, fields.active,
    ];
    if (id) {
      await env.DB.prepare(
        "UPDATE promotions SET title = ?, subtitle = ?, validity = ?, file_type = ?, object_key = ?, duration_seconds = ?, display_order = ?, active = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
      ).bind(...values, id).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO promotions (id, title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(promotionId, ...values).run();
    }
  } catch (error) {
    if (upload) {
      try { await env.MEDIA.delete(objectKey); } catch (cleanupError) {
        console.error("Promotion upload cleanup failed", cleanupError);
      }
    }
    if (String(error?.message).includes("CHECK constraint")) return fail(400, "Los datos de la promoción no cumplen las reglas.");
    throw error;
  }
  const eventType = id ? "promocion_editada" : "promocion_creada";
  const auditRecorded = await recordAudit(env.DB, request, actor, eventType, promotionId, { title: fields.title });
  if (id && upload && existing.object_key !== objectKey) {
    try { await env.MEDIA.delete(existing.object_key); } catch (error) {
      console.error("Old promotion asset cleanup failed", error);
    }
  }
  return json({ ...(await env.DB.prepare("SELECT * FROM promotions WHERE id = ?").bind(promotionId).first()), audit_recorded: auditRecorded }, id ? 200 : 201);
}

export async function mediaRoute(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/media/")) return null;
  if (!["GET", "HEAD"].includes(request.method)) return fail(405, "Método no permitido.");
  if (!env.MEDIA) return fail(404, "Archivo no encontrado.");
  let key;
  try { key = decodeURIComponent(url.pathname.slice("/media/".length)); } catch { return fail(404, "Archivo no encontrado."); }
  if (!/^[0-9a-f-]{36}\/[0-9a-f]{32}\.(jpg|jpeg|png|webp|gif|mp4|webm|ogg)$/i.test(key)) {
    return fail(404, "Archivo no encontrado.");
  }
  const rangeHeader = request.method === "GET" ? request.headers.get("range") : null;
  if (request.method === "HEAD") {
    const metadata = await env.MEDIA.head(key);
    if (!metadata) return fail(404, "Archivo no encontrado.");
    const headers = new Headers();
    metadata.writeHttpMetadata?.(headers);
    headers.set("accept-ranges", "bytes");
    headers.set("content-length", String(metadata.size));
    headers.set("cache-control", "public, max-age=3600");
    headers.set("x-content-type-options", "nosniff");
    return new Response(null, { status: 200, headers });
  }
  let object;
  let status = 200;
  let rangeOffset = null;
  let rangeLength = null;
  if (rangeHeader && !request.headers.has("if-range")) {
    const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416, headers: { "content-range": "bytes */*" } });
    const metadata = await env.MEDIA.head(key);
    if (!metadata) return fail(404, "Archivo no encontrado.");
    const size = metadata.size;
    let start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
    let end = match[2] && match[1] ? Number(match[2]) : size - 1;
    if (!match[1] && Number(match[2]) === 0) start = size;
    if (start >= size || end < start || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    }
    end = Math.min(end, size - 1);
    object = await env.MEDIA.get(key, { range: { offset: start, length: end - start + 1 } });
    if (!object) return fail(404, "Archivo no encontrado.");
    status = 206;
    rangeOffset = start;
    rangeLength = end - start + 1;
  } else {
    object = await env.MEDIA.get(key);
    if (!object) return fail(404, "Archivo no encontrado.");
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("accept-ranges", "bytes");
  if (object.httpEtag) headers.set("etag", object.httpEtag);
  if (status === 200) headers.set("content-length", String(object.size));
  if (status === 206) {
    headers.set("content-range", `bytes ${rangeOffset}-${rangeOffset + rangeLength - 1}/${object.size}`);
    headers.set("content-length", String(rangeLength));
  }
  headers.set("cache-control", "public, max-age=3600");
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "default-src 'none'; sandbox");
  return new Response(object.body, { status, headers });
}

const ORPHAN_MIN_AGE_MS = 10 * 60 * 1000;   // no se tocan archivos recién subidos (aún pueden estar a punto de guardarse en D1)
const ORPHAN_REPORT_LIMIT = 100;

/** Busca (y opcionalmente elimina) objetos de R2 que ninguna promoción referencia. Por defecto solo informa (dry_run). */
async function cleanupOrphans(request, env, staff) {
  if (!env.MEDIA?.list) return fail(503, "El almacenamiento R2 no está configurado.");
  let dryRun = true;
  try { dryRun = (await request.json())?.dry_run !== false; } catch { /* sin cuerpo: se asume simulacro */ }
  // Las fotos de productos también viven en R2: no son huérfanas.
  const referenced = new Set([
    ...((await env.DB.prepare("SELECT object_key FROM promotions").all()).results ?? []).map((row) => row.object_key),
    ...((await env.DB.prepare("SELECT image_key FROM products WHERE image_key IS NOT NULL").all()).results ?? []).map((row) => row.image_key),
  ]);
  const orphans = [];
  let cursor;
  let scanned = 0;
  do {
    const page = await env.MEDIA.list({ cursor, limit: 500 });
    for (const object of page.objects ?? []) {
      scanned += 1;
      const uploaded = object.uploaded ? new Date(object.uploaded).getTime() : 0;
      if (!referenced.has(object.key) && Date.now() - uploaded > ORPHAN_MIN_AGE_MS) orphans.push(object.key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  let removed = 0;
  if (!dryRun) {
    for (const key of orphans) {
      try { await env.MEDIA.delete(key); removed += 1; } catch (error) { console.error("Orphan cleanup failed", key, error); }
    }
  }
  const auditRecorded = await recordAudit(env.DB, request, staff, "r2_huerfanos", "media", { dry_run: dryRun, scanned, orphans: orphans.length, removed });
  return json({ dry_run: dryRun, scanned, orphans: orphans.length, removed, keys: orphans.slice(0, ORPHAN_REPORT_LIMIT), audit_recorded: auditRecorded });
}

export async function handlePromotionRoute(request, env, staff = null) {
  const url = new URL(request.url);
  if (url.pathname === "/api/promotions" && request.method === "GET") {
    if (!staff) return fail(401, "Debes iniciar sesión para ver las promociones.");
    if (!env.MEDIA) return json({ promotions: [] }, 200, { "cache-control": "no-store" });
    return json({ promotions: await listPromotions(env, true) }, 200, { "cache-control": "no-store" });
  }
  if (!url.pathname.startsWith("/api/promotions/admin")) return null;
  if (!staff || staff.role !== "admin") return fail(403, "Solo administración puede gestionar promociones.");
  if (!env.MEDIA) return fail(503, "La carga de promociones está desactivada en el despliegue sin R2.");
  if (url.pathname === "/api/promotions/admin" && request.method === "GET") {
    return json({ results: await listPromotions(env, false) });
  }
  if (url.pathname === "/api/promotions/admin" && request.method === "POST") {
    return savePromotion(request, env, staff, null);
  }
  if (url.pathname === "/api/promotions/admin/cleanup" && request.method === "POST") return cleanupOrphans(request, env, staff);
  const match = url.pathname.match(/^\/api\/promotions\/admin\/([0-9a-f-]{36})$/i);
  if (!match) return fail(404, "Ruta de promociones no encontrada.");
  const id = match[1];
  if (request.method === "PATCH") return savePromotion(request, env, staff, id);
  if (request.method === "DELETE") {
    const row = await env.DB.prepare("SELECT id, title, object_key FROM promotions WHERE id = ?").bind(id).first();
    if (!row) return fail(404, "Promoción no encontrada.");
    await env.DB.prepare("DELETE FROM promotions WHERE id = ?").bind(id).run();
    const auditRecorded = await recordAudit(env.DB, request, staff, "promocion_eliminada", id, { title: row.title });
    let mediaDeleted = true;
    try { if (env.MEDIA) await env.MEDIA.delete(row.object_key); else mediaDeleted = false; } catch (error) {
      mediaDeleted = false;
      console.error("Promotion asset cleanup failed", error);
    }
    return json({ id, deleted: true, media_deleted: mediaDeleted, audit_recorded: auditRecorded });
  }
  return fail(405, "Método no permitido.");
}
