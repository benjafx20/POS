import test from "node:test";
import assert from "node:assert/strict";
import { handlePromotionRoute, mediaRoute } from "../src/promotions.js";
import { normalizeDisplayState } from "../src/display.js";

function promotionEnvironment(initial = []) {
  const rows = new Map(initial.map((row) => [row.id, { ...row }]));
  const objects = new Map();
  const queries = [];
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) {
          values = args;
          queries.push({ sql, values });
          return statement;
        },
        async first() {
          if (sql.startsWith("SELECT id, object_key FROM promotions")) {
            const row = rows.get(values[0]);
            return row ? { id: row.id, object_key: row.object_key } : null;
          }
          if (sql.startsWith("SELECT file_type FROM promotions")) {
            const row = rows.get(values[0]);
            return row ? { file_type: row.file_type } : null;
          }
          if (sql.startsWith("SELECT * FROM promotions")) return rows.get(values[0]) ?? null;
          return null;
        },
        async all() {
          return {
            results: [...rows.values()]
              .filter((row) => !sql.includes("WHERE active = 1") || row.active === 1)
              .sort((left, right) => left.display_order - right.display_order),
          };
        },
        async run() {
          if (sql.startsWith("INSERT INTO promotions")) {
            const [id, title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active] = values;
            rows.set(id, { id, title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active });
          } else if (sql.startsWith("UPDATE promotions SET")) {
            const [title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active, id] = values;
            rows.set(id, { ...rows.get(id), title, subtitle, validity, file_type, object_key, duration_seconds, display_order, active });
          } else if (sql.startsWith("DELETE FROM promotions")) {
            rows.delete(values[0]);
          }
          return { success: true };
        },
      };
      return statement;
    },
  };
  const MEDIA = {
    async put(key, value, options) {
      const bytes = typeof value?.arrayBuffer === "function" ? new Uint8Array(await value.arrayBuffer()) : new Uint8Array(value);
      objects.set(key, { bytes, contentType: options.httpMetadata.contentType });
    },
    async delete(key) { objects.delete(key); },
    async head(key) {
      const object = objects.get(key);
      return object ? { size: object.bytes.length, writeHttpMetadata(headers) { headers.set("content-type", object.contentType); } } : null;
    },
    async get(key, options = {}) {
      const object = objects.get(key);
      if (!object) return null;
      const offset = options.range?.offset ?? 0;
      const length = options.range?.length ?? object.bytes.length;
      return {
        size: object.bytes.length,
        body: object.bytes.slice(offset, offset + length),
        writeHttpMetadata(headers) { headers.set("content-type", object.contentType); },
      };
    },
  };
  return { env: { DB: db, MEDIA }, rows, objects, queries };
}

function promotionForm({ file = null, title = "Promo", fileType = "image" } = {}) {
  const form = new FormData();
  form.set("title", title);
  form.set("subtitle", "Oferta");
  form.set("validity", "Hasta agotar stock");
  form.set("file_type", fileType);
  form.set("duration_seconds", "12");
  form.set("display_order", "1");
  form.set("active", "on");
  if (file) form.set("file", file);
  return form;
}

test("the promotions list needs a session, then returns only active entries and hides stored object keys", async () => {
  const active = {
    id: "11111111-1111-4111-8111-111111111111",
    title: "Activa", subtitle: "", validity: "", file_type: "image",
    object_key: "11111111-1111-4111-8111-111111111111/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png",
    duration_seconds: 10, display_order: 0, active: 1,
  };
  const inactive = { ...active, id: "22222222-2222-4222-8222-222222222222", title: "Inactiva", active: 0 };
  const { env } = promotionEnvironment([active, inactive]);
  assert.equal((await handlePromotionRoute(new Request("https://pos.test/api/promotions"), env)).status, 401, "sin sesión no se listan");
  const response = await handlePromotionRoute(new Request("https://pos.test/api/promotions"), env, { id: "caja-1", role: "cashier" });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.promotions.length, 1);
  assert.equal(body.promotions[0].title, "Activa");
  assert.equal(body.promotions[0].url, `/media/${encodeURIComponent(active.object_key)}`);
  assert.equal("object_key" in body.promotions[0], false);
});

test("promotion writes require an administrator and validate actual file signatures", async () => {
  const { env, objects, queries } = promotionEnvironment();
  const url = "https://pos.test/api/promotions/admin";
  const denied = await handlePromotionRoute(new Request(url, { method: "POST" }), env);
  assert.equal(denied.status, 403);
  assert.equal(queries.length, 0);

  const invalidForm = promotionForm({
    file: new File([new Uint8Array([0, 1, 2, 3])], "fake.png", { type: "image/png" }),
  });
  const invalid = await handlePromotionRoute(new Request(url, { method: "POST", body: invalidForm }), env, { id: "admin-1", role: "admin" });
  assert.equal(invalid.status, 400);
  assert.equal(objects.size, 0);

  const validForm = promotionForm({
    file: new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])], "cover.png", { type: "image/png" }),
  });
  const valid = await handlePromotionRoute(new Request(url, { method: "POST", body: validForm }), env, { id: "admin-1", username: "admin", role: "admin" });
  const created = await valid.json();
  assert.equal(valid.status, 201);
  assert.equal(objects.size, 1);
  assert.equal(created.title, "Promo");
});

test("promotion media supports byte ranges for video playback", async () => {
  const { env, objects } = promotionEnvironment();
  const key = "11111111-1111-4111-8111-111111111111/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp4";
  objects.set(key, { bytes: new Uint8Array([0, 1, 2, 3, 4, 5]), contentType: "video/mp4" });
  const response = await mediaRoute(new Request(`https://pos.test/media/${key}`, { headers: { range: "bytes=2-4" } }), env);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 2-4/6");
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [2, 3, 4]);
});

test("display state accepts valid cart and payment data while rejecting invalid totals", () => {
  assert.deepEqual(normalizeDisplayState({
    type: "carrito",
    items: [{ nombre: "Libro", cantidad: 2, precio: 1000, subtotal: 1800, descuento: 200 }],
    subtotal: 2000, descuento: 200, neto: 1513, iva: 287, total: 1800,
  }).items[0], {
    nombre: "Libro", cantidad: 2, precio: 1000, descuento: 200,
    descuento_porcentaje: "0", descuento_nombre: "", subtotal: 1800,
  });
  assert.throws(() => normalizeDisplayState({
    type: "gracias", total: -1, pagos: [],
  }), /total no es válido/);
});
