import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { crearBaseConMigraciones } from "./helpers/sqlite_d1.js";
import { parseCatalogCsv, normalizeCatalogRows } from "../src/catalog.js";

const SEED = new URL("../seed/demo_catalogo_stock_simulado.sql", import.meta.url);
const CSV_DIR = new URL("../seed/csv/", import.meta.url);

test("el SQL de datos de prueba se aplica sobre el esquema del POS y deja la base consistente", () => {
  const db = crearBaseConMigraciones();
  const sql = fs.readFileSync(SEED, "utf8");
  assert.match(sql, /^-- DATOS DE PRUEBA.*STOCK SIMULADO/);
  assert.match(sql, /--local/);
  db.exec(sql);
  const cuenta = (tabla) => db.prepare(`SELECT COUNT(*) AS n FROM ${tabla}`).get().n;
  assert.equal(cuenta("products"), 948);
  assert.ok(cuenta("categories") >= 5 && cuenta("brands") >= 5);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(cuenta("stock_history"), 0, "el stock simulado no inventa movimientos ni usuarios");
  const { sinStock, bajo, normal } = db.prepare(`SELECT SUM(stock = 0) AS sinStock, SUM(stock BETWEEN 1 AND 5) AS bajo, SUM(stock > 5) AS normal FROM products`).get();
  assert.ok(sinStock > 10 && bajo > 30 && normal > 600, `distribución ${sinStock}/${bajo}/${normal}`);
  assert.equal(db.prepare("SELECT MAX(stock) AS m FROM products").get().m <= 60, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM products WHERE barcode IS NOT NULL").get().n, 948 - 168, "los códigos de barras repetidos del archivo se dejaron solo en el primer producto");
  const regla = db.prepare("SELECT name, price_clp, minimum_stock, active FROM products WHERE sku = 'P000001'").get();
  assert.deepEqual([regla.name, regla.price_clp, regla.minimum_stock, regla.active], ["CINTA ENMASCARAR 25 MM", 1290, 5, 1], "nombre y precio tal como vienen en la lista");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM products WHERE price_clp < 0").get().n, 0);
});

test("el SQL de prueba es repetible solo sobre una base vacía (no duplica productos)", () => {
  const db = crearBaseConMigraciones();
  const sql = fs.readFileSync(SEED, "utf8");
  db.exec(sql);
  assert.throws(() => db.exec(sql), /UNIQUE|constraint/i);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM products").get().n, 948);
});

test("los CSV de prueba para importar desde el POS cumplen el formato y los límites de su propia validación", () => {
  const archivos = fs.readdirSync(CSV_DIR).filter((f) => f.endsWith(".csv")).sort();
  assert.equal(archivos.length, 10);
  let total = 0;
  const skus = new Set();
  for (const archivo of archivos) {
    const filas = parseCatalogCsv(fs.readFileSync(new URL(archivo, CSV_DIR), "utf8"));
    assert.ok(filas.length >= 1 && filas.length <= 100, `${archivo}: ${filas.length} filas`);
    const normalizadas = normalizeCatalogRows(filas, { categories: new Map(), brands: new Map(), suppliers: new Map() });
    for (const item of normalizadas) { assert.ok(!skus.has(item.sku), `SKU repetido entre archivos: ${item.sku}`); skus.add(item.sku); }
    total += normalizadas.length;
  }
  assert.equal(total, 948);
});

test("el CSV y el SQL describen el mismo catálogo (mismos SKU, precios y stock)", () => {
  const db = crearBaseConMigraciones();
  db.exec(fs.readFileSync(SEED, "utf8"));
  const enBase = new Map(db.prepare("SELECT sku, price_clp, stock FROM products").all().map((p) => [p.sku, `${p.price_clp}|${p.stock}`]));
  for (const archivo of fs.readdirSync(CSV_DIR).filter((f) => f.endsWith(".csv"))) {
    for (const fila of parseCatalogCsv(fs.readFileSync(new URL(archivo, CSV_DIR), "utf8"))) {
      const [sku, precio, stock] = [fila.sku, Number(fila.sale_price_clp), Number(fila.current_stock)];
      assert.equal(enBase.get(sku), `${precio}|${stock}`, sku);
    }
  }
});
