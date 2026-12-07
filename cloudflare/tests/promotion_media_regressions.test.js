import test from "node:test";
import assert from "node:assert/strict";
import { handlePromotionRoute, mediaRoute } from "../src/promotions.js";

const ADMIN = { id: "admin-1", username: "admin", role: "admin" };
const BASE = "https://pos.test";
const PNG = [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10];
const MP4 = [0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d];

function environment({ failWrites = null, failMediaDelete = false, pageSize = 2 } = {}) {
  const rows = new Map();
  const objects = new Map();
  const deleted = [];
  const db = { prepare(sql) {
    let values = [];
    const statement = {
      bind(...args) { values = args; return statement; },
      async first() {
        if (sql.startsWith("SELECT id, object_key FROM promotions")) { const row = rows.get(values[0]); return row ? { id: row.id, object_key: row.object_key } : null; }
        if (sql.startsWith("SELECT id, title, object_key FROM promotions")) { const row = rows.get(values[0]); return row ? { id: row.id, title: row.title, object_key: row.object_key } : null; }
        if (sql.startsWith("SELECT file_type FROM promotions")) { const row = rows.get(values[0]); return row ? { file_type: row.file_type } : null; }
        if (sql.startsWith("SELECT * FROM promotions")) return rows.get(values[0]) ?? null;
        return null;
      },
      async all() { return { results: [...rows.values()] }; },
      async run() {
        if (failWrites && (sql.startsWith("INSERT INTO promotions") || sql.startsWith("UPDATE promotions"))) throw new Error(failWrites);
        if (sql.startsWith("INSERT INTO promotions")) {
          const [id, title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active] = values;
          rows.set(id, { id, title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active });
        } else if (sql.startsWith("UPDATE promotions SET")) {
          const [title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active, id] = values;
          rows.set(id, { ...rows.get(id), title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active });
        } else if (sql.startsWith("DELETE FROM promotions")) rows.delete(values[0]);
        return { success: true };
      },
    };
    return statement;
  } };
  const MEDIA = {
    async put(key, value, options) {
      const bytes = typeof value?.arrayBuffer === "function" ? new Uint8Array(await value.arrayBuffer()) : new Uint8Array(value);
      objects.set(key, { bytes, contentType: options.httpMetadata.contentType, uploaded: new Date() });
    },
    async delete(key) { if (failMediaDelete) throw new Error("R2 no disponible"); deleted.push(key); objects.delete(key); },
    async list({ cursor, limit = 500 } = {}) {   // páginas pequeñas para probar la paginación
      const all = [...objects.entries()].map(([key, object]) => ({ key, uploaded: object.uploaded }));
      const start = cursor ? Number(cursor) : 0;
      const page = all.slice(start, start + Math.min(limit, pageSize));
      return { objects: page, truncated: start + page.length < all.length, cursor: String(start + page.length) };
    },
    async head(key) {
      const object = objects.get(key);
      return object ? { size: object.bytes.length, writeHttpMetadata(headers) { headers.set("content-type", object.contentType); } } : null;
    },
    async get(key, options = {}) {
      const object = objects.get(key);
      if (!object) return null;
      const offset = options.range?.offset ?? 0;
      const length = options.range?.length ?? object.bytes.length;
      return { size: object.bytes.length, body: object.bytes.slice(offset, offset + length), httpEtag: '"abc"', writeHttpMetadata(headers) { headers.set("content-type", object.contentType); } };
    },
  };
  return { env: { DB: db, MEDIA }, rows, objects, deleted };
}

function form({ file, name = "archivo.png", fileType = "image", title = "Promo", duration = "10", order = "0" } = {}) {
  const data = new FormData();
  data.set("title", title); data.set("subtitle", ""); data.set("validity", ""); data.set("file_type", fileType);
  data.set("duration_seconds", duration); data.set("display_order", order); data.set("active", "on");
  if (file) data.set("file", new File([new Uint8Array(file)], name));
  return data;
}
const create = (env, data, headers = {}) => handlePromotionRoute(new Request(`${BASE}/api/promotions/admin`, { method: "POST", body: data, headers }), env, ADMIN);
const KEY = "11111111-1111-4111-8111-111111111111/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp4";
const withVideo = () => { const env = environment(); env.objects.set(KEY, { bytes: new Uint8Array([10, 11, 12, 13, 14, 15]), contentType: "video/mp4" }); return env; };
const media = (env, init = {}, key = KEY) => mediaRoute(new Request(`${BASE}/media/${key}`, init), env.env);

test("videos are accepted by signature and stored with their real content type", async () => {
  const environmentWithMedia = environment();
  const response = await create(environmentWithMedia.env, form({ file: MP4, name: "oferta.mp4", fileType: "video" }));
  assert.equal(response.status, 201);
  const [[key, stored]] = [...environmentWithMedia.objects.entries()];
  assert.match(key, /^[0-9a-f-]{36}\/[0-9a-f]{32}\.mp4$/);
  assert.equal(stored.contentType, "video/mp4");
});

test("uploads are rejected when type, extension, signature, size or fields do not match", async () => {
  const cases = [
    ["png bytes named mp4", form({ file: PNG, name: "falso.mp4", fileType: "video" }), 400],
    ["video type with image extension", form({ file: MP4, name: "x.png", fileType: "video" }), 400],
    ["executable renamed as image", form({ file: [0x4d, 0x5a, 0x90, 0], name: "virus.png" }), 400],
    ["svg is not allowed", form({ file: [0x3c, 0x73, 0x76, 0x67], name: "x.svg" }), 400],
    ["missing file for a new promotion", form(), 400],
    ["duration out of range", form({ file: PNG, duration: "0" }), 400],
    ["empty title", form({ file: PNG, title: " " }), 400],
  ];
  for (const [label, data, status] of cases) {
    const { env, objects } = environment();
    const response = await create(env, data);
    assert.equal(response.status, status, label);
    assert.equal(objects.size, 0, `${label}: no debe quedar nada en R2`);
  }
  const { env } = environment();
  const oversized = await create(env, form({ file: PNG }), { "content-length": String(60 * 1024 * 1024) });
  assert.equal(oversized.status, 413);
});

test("replacing a file removes the old object only after the database is updated", async () => {
  const { env, objects, deleted } = environment();
  const created = await (await create(env, form({ file: PNG }))).json();
  const [oldKey] = [...objects.keys()];
  const response = await handlePromotionRoute(new Request(`${BASE}/api/promotions/admin/${created.id}`, { method: "PATCH", body: form({ file: PNG, name: "nuevo.png", title: "Nueva" }) }), env, ADMIN);
  assert.equal(response.status, 200);
  assert.deepEqual(deleted, [oldKey]);
  assert.equal(objects.size, 1);
  assert.notEqual([...objects.keys()][0], oldKey);
});

test("a database failure after uploading removes the orphan object", async () => {
  const failing = environment({ failWrites: "D1 no disponible" });
  await assert.rejects(() => create(failing.env, form({ file: PNG })), /D1 no disponible/);
  assert.equal(failing.objects.size, 0);
  const constraint = environment({ failWrites: "CHECK constraint failed: duration_seconds" });
  const response = await create(constraint.env, form({ file: PNG }));
  assert.equal(response.status, 400);
  assert.equal(constraint.objects.size, 0);
});

test("deleting a promotion removes the row and the file, and reports when R2 cleanup fails", async () => {
  const { env, objects, rows } = environment();
  const created = await (await create(env, form({ file: PNG }))).json();
  const response = await handlePromotionRoute(new Request(`${BASE}/api/promotions/admin/${created.id}`, { method: "DELETE" }), env, ADMIN);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.media_deleted, true);
  assert.equal(rows.size, 0);
  assert.equal(objects.size, 0);
  const flaky = environment({ failMediaDelete: true });
  const second = await (await create(flaky.env, form({ file: PNG }))).json();
  const bad = await (await handlePromotionRoute(new Request(`${BASE}/api/promotions/admin/${second.id}`, { method: "DELETE" }), flaky.env, ADMIN)).json();
  assert.equal(bad.deleted, true);
  assert.equal(bad.media_deleted, false);
});

test("byte ranges: open ended, suffix, invalid and unsatisfiable requests", async () => {
  const env = withVideo();
  const open = await media(env, { headers: { range: "bytes=3-" } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get("content-range"), "bytes 3-5/6");
  assert.equal(open.headers.get("content-length"), "3");
  assert.deepEqual([...new Uint8Array(await open.arrayBuffer())], [13, 14, 15]);
  const suffix = await media(env, { headers: { range: "bytes=-2" } });
  assert.equal(suffix.headers.get("content-range"), "bytes 4-5/6");
  const clamped = await media(env, { headers: { range: "bytes=4-999" } });
  assert.equal(clamped.headers.get("content-range"), "bytes 4-5/6");
  for (const range of ["bytes=9-12", "bytes=5-2", "bytes=abc", "bytes=-0", "bytes=-"]) {
    const response = await media(env, { headers: { range } });
    assert.equal(response.status, 416, range);
  }
  assert.equal((await media(env, { headers: { range: "bytes=9-12" } })).headers.get("content-range"), "bytes */6");
});

test("full responses advertise length and ranges; HEAD returns headers without a body", async () => {
  const env = withVideo();
  const full = await media(env);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("content-length"), "6");
  assert.equal(full.headers.get("content-type"), "video/mp4");
  assert.equal(full.headers.get("x-content-type-options"), "nosniff");
  const head = await media(env, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "6");
  assert.equal(await head.text(), "");
  assert.equal((await media(env, { method: "HEAD" }, "11111111-1111-4111-8111-111111111111/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.mp4")).status, 404);
});

test("media keys outside the expected format and unsafe methods are refused", async () => {
  const env = withVideo();
  // El navegador/URL normaliza «..» y deja la ruta fuera de /media/: esta función no la atiende (devuelve null) y el Worker no la sirve desde R2.
  for (const key of ["../secret.txt", "%2e%2e/secret"]) assert.equal(await media(env, {}, key), null, key);
  for (const key of ["..%2f..%2fsecret", "no-uuid/abc.mp4", `${KEY}.exe`, `${KEY}%00`]) {
    assert.equal((await media(env, {}, key)).status, 404, key);
  }
  assert.equal((await media(env, { method: "POST" })).status, 405);
  assert.equal((await media(env, { method: "DELETE" })).status, 405);
});

// ---- limpieza de archivos huérfanos en R2 ----
const OLD = new Date(Date.now() - 60 * 60 * 1000);
const orphanKey = (n) => `22222222-2222-4222-8222-22222222222${n}/${String(n).repeat(32)}.png`;
function withOrphans() {
  const environmentWithOrphans = environment();
  const { objects, rows } = environmentWithOrphans;
  const kept = orphanKey(0);
  objects.set(kept, { bytes: new Uint8Array(PNG), contentType: "image/png", uploaded: OLD });
  rows.set("p1", { id: "p1", object_key: kept });
  objects.set(orphanKey(1), { bytes: new Uint8Array(PNG), contentType: "image/png", uploaded: OLD });
  objects.set(orphanKey(2), { bytes: new Uint8Array(PNG), contentType: "image/png", uploaded: OLD });
  objects.set(orphanKey(3), { bytes: new Uint8Array(PNG), contentType: "image/png", uploaded: new Date() });   // recién subido
  return environmentWithOrphans;
}
const cleanup = (env, body, staff = ADMIN) => handlePromotionRoute(new Request(`${BASE}/api/promotions/admin/cleanup`, { method: "POST", body }), env, staff);

test("orphan cleanup reports by default, spares referenced and recent files, and paginates", async () => {
  const { env, objects } = withOrphans();
  const report = await (await cleanup(env)).json();
  assert.equal(report.dry_run, true);
  assert.equal(report.scanned, 4, "recorre todas las páginas de R2");
  assert.equal(report.orphans, 2);
  assert.equal(report.removed, 0);
  assert.deepEqual(report.keys.sort(), [orphanKey(1), orphanKey(2)]);
  assert.equal(objects.size, 4);
});

test("orphan cleanup deletes only old unreferenced files when dry_run is false", async () => {
  const { env, objects } = withOrphans();
  const report = await (await cleanup(env, JSON.stringify({ dry_run: false }))).json();
  assert.equal(report.removed, 2);
  assert.deepEqual([...objects.keys()].sort(), [orphanKey(0), orphanKey(3)]);
  const flaky = withOrphans();
  flaky.env.MEDIA.delete = async () => { throw new Error("R2 no disponible"); };
  const errorReport = await (await cleanup(flaky.env, JSON.stringify({ dry_run: false }))).json();
  assert.equal(errorReport.removed, 0);
});

test("orphan cleanup is administrator-only and needs R2", async () => {
  const { env } = withOrphans();
  assert.equal((await cleanup(env, "{}", { id: "c", role: "cashier" })).status, 403);
  assert.equal((await cleanup(env, "{}", null)).status, 403);
  const noR2 = await cleanup({ DB: env.DB }, "{}");
  assert.equal(noR2.status, 503);
  const get = await handlePromotionRoute(new Request(`${BASE}/api/promotions/admin/cleanup`), env, ADMIN);
  assert.equal(get.status, 404);
});

test("the no-R2 deployment keeps the customer screen functional and disables uploads", async () => {
  const { env } = environment();
  delete env.MEDIA;

  const anonymous = await handlePromotionRoute(new Request(`${BASE}/api/promotions`), env);
  assert.equal(anonymous.status, 401);

  const publicList = await handlePromotionRoute(new Request(`${BASE}/api/promotions`), env, { id: "cashier-1", role: "cashier" });
  assert.equal(publicList.status, 200);
  assert.deepEqual(await publicList.json(), { promotions: [] });

  const adminList = await handlePromotionRoute(new Request(`${BASE}/api/promotions/admin`), env, ADMIN);
  assert.equal(adminList.status, 503);
  assert.match((await adminList.json()).detalle, /desactivada/);

  const mediaResponse = await mediaRoute(new Request(`${BASE}/media/${KEY}`), env);
  assert.equal(mediaResponse.status, 404);
});
