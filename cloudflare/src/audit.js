export async function recordAudit(db, request, actor, eventType, targetId, details) {
  try {
    await db.prepare(
      "INSERT INTO audit_events (event_type, actor_id, actor_username, actor_role, target_id, details_json, client_ip) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).bind(
      eventType,
      actor?.id ?? null,
      actor?.username ?? "desconocido",
      actor?.role ?? "",
      targetId == null ? null : String(targetId),
      JSON.stringify(details ?? {}),
      request?.headers?.get("cf-connecting-ip") ?? null,
    ).run();
    return true;
  } catch {
    return false;
  }
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, detail) => json({ detalle: detail }, status);

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export async function handleAuditRoute(request, env, actor) {
  const url = new URL(request.url);
  if (url.pathname !== "/api/audit" || request.method !== "GET") return null;
  if (actor.role !== "admin") return fail(403, "Solo administración puede consultar la auditoría.");

  const eventType = (url.searchParams.get("tipo") ?? "").trim();
  const username = (url.searchParams.get("usuario") ?? "").trim();
  const from = (url.searchParams.get("fecha_desde") ?? "").trim();
  const through = (url.searchParams.get("fecha_hasta") ?? "").trim();
  if (eventType.length > 100 || username.length > 100) return fail(400, "El filtro es demasiado largo.");
  if ((from && !validDate(from)) || (through && !validDate(through))) {
    return fail(400, "Las fechas deben tener el formato AAAA-MM-DD.");
  }
  if (from && through && from > through) return fail(400, "La fecha inicial no puede superar la fecha final.");

  const conditions = [];
  const bindings = [];
  if (eventType) {
    conditions.push("event_type = ?");
    bindings.push(eventType);
  }
  if (username) {
    conditions.push("instr(lower(actor_username), lower(?)) > 0");
    bindings.push(username);
  }
  if (from) {
    conditions.push("created_at >= ?");
    bindings.push(`${from}T00:00:00.000Z`);
  }
  if (through) {
    const end = new Date(`${through}T00:00:00.000Z`);
    end.setUTCDate(end.getUTCDate() + 1);
    conditions.push("created_at < ?");
    bindings.push(end.toISOString());
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const pageRaw = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
  if (!Number.isSafeInteger(pageRaw) || pageRaw < 1) return fail(400, "La página no es válida.");
  const perPage = 25;
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM audit_events ${where}`)
    .bind(...bindings).first();
  const total = Number(count?.count ?? 0);
  const pages = Math.max(1, Math.ceil(total / perPage));
  const page = Math.min(pageRaw, pages);
  const { results } = await env.DB.prepare(
    `SELECT id, event_type, actor_id, actor_username, actor_role, target_id, details_json, client_ip, created_at FROM audit_events ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
  ).bind(...bindings, perPage, (page - 1) * perPage).all();
  return json({
    results: (results ?? []).map((event) => {
      let details = {};
      try {
        details = JSON.parse(event.details_json);
      } catch {
        details = { error: "El detalle almacenado no es válido." };
      }
      return { ...event, details };
    }),
    types: (await env.DB.prepare("SELECT DISTINCT event_type FROM audit_events ORDER BY event_type").all())
      .results?.map((row) => row.event_type) ?? [],
    page,
    pages,
    total,
    per_page: perPage,
  });
}
