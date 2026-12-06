import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { handleCatalogRoute } from "../src/catalog.js";
import { parseStockWorkbook } from "../src/xlsx-stock.js";
import { crearBaseConMigraciones } from "./helpers/sqlite_d1.js";

function xmlEscape(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function workbook(headers, rows, { formulaCell = false } = {}) {
  const shared = [...new Set([...headers, ...rows.flat().filter((value) => typeof value === "string")])];
  const sharedIndex = new Map(shared.map((value, index) => [value, index]));
  const stringCell = (address, value) =>
    `<c r="${address}" t="s"><v>${sharedIndex.get(value)}</v></c>`;
  const rowXml = [headers, ...rows].map((row, rowIndex) => {
    const cells = row.map((value, columnIndex) => {
      const address = `${String.fromCharCode(65 + columnIndex)}${rowIndex + 1}`;
      if (typeof value === "number") {
        return formulaCell && rowIndex === 1 && columnIndex === 1
          ? `<c r="${address}"><f>2+3</f><v>${value}</v></c>`
          : `<c r="${address}"><v>${value}</v></c>`;
      }
      return stringCell(address, value);
    }).join("");
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join("");
  return zipSync({
    "xl/workbook.xml": strToU8(
      '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Stock" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    "xl/_rels/workbook.xml.rels": strToU8(
      '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    ),
    "xl/sharedStrings.xml": strToU8(
      `<sst>${shared.map((value) => `<si><t>${xmlEscape(value)}</t></si>`).join("")}</sst>`,
    ),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet><sheetData>${rowXml}</sheetData></worksheet>`),
  });
}

function d1(db) {
  const statement = (sql) => {
    let values = [];
    const prepared = {
      sql,
      bind(...args) {
        values = args;
        prepared.values = values;
        return prepared;
      },
      first: async () => db.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...values) }),
      run: async () => {
        const result = db.prepare(sql).run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    };
    return prepared;
  };
  return {
    prepare: statement,
    async batch(statements) {
      db.exec("BEGIN");
      try {
        for (const item of statements) db.prepare(item.sql).run(...item.values);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return statements.map(() => ({ success: true }));
    },
  };
}

function importRequest(bytes, { mode = "replace", source = "conteo verificado" } = {}) {
  const form = new FormData();
  form.set("file", new Blob([bytes]), "stock.xlsx");
  form.set("mode", mode);
  form.set("source_reference", source);
  form.set("stock_verified", "true");
  return new Request("https://pos.example/api/stock/import/preview", { method: "POST", body: form });
}

function seedDatabase() {
  const db = crearBaseConMigraciones();
  db.prepare(
    "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) VALUES ('admin-1', 'admin', 'Admin', 'admin', 'salt', 'hash')",
  ).run();
  db.prepare("INSERT INTO products (id, sku, barcode, name, price_clp, stock) VALUES ('book-1', 'SKU-1', '1001', 'Libro 1', 500, 2)").run();
  db.prepare("INSERT INTO products (id, sku, barcode, name, price_clp, stock) VALUES ('book-2', 'SKU-2', '1002', 'Libro 2', 700, 4)").run();
  return db;
}

test("Excel stock preview parses SKU/stock columns and never applies changes before confirmation", async () => {
  const db = seedDatabase();
  const env = { DB: d1(db) };
  const response = await handleCatalogRoute(
    importRequest(workbook(["SKU", "Stock actual"], [["SKU-1", 8]])),
    env,
    { id: "admin-1", role: "admin", username: "admin" },
  );
  assert.equal(response.status, 201);
  const preview = await response.json();
  assert.equal(preview.mode, "replace");
  assert.equal(preview.preview_rows[0].previous_stock, 2);
  assert.equal(preview.preview_rows[0].new_stock, 8);
  assert.equal(db.prepare("SELECT stock FROM products WHERE id = 'book-1'").get().stock, 2);

  const applied = await handleCatalogRoute(new Request(
    `https://pos.example/api/stock/import/${preview.import_id}/apply`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmation: `APLICAR ${preview.import_id}` }) },
  ), env, { id: "admin-1", role: "admin", username: "admin" });
  assert.equal(applied.status, 200);
  assert.equal(db.prepare("SELECT stock FROM products WHERE id = 'book-1'").get().stock, 8);
  const history = db.prepare("SELECT stock_import_id, previous_stock, new_stock FROM stock_history WHERE product_id = 'book-1'").get();
  assert.equal(history.stock_import_id, preview.import_id);
  assert.equal(history.previous_stock, 2);
  assert.equal(history.new_stock, 8);
  db.close();
});

test("Excel stock import can add receipts and rejects stale previews atomically", async () => {
  const db = seedDatabase();
  const env = { DB: d1(db) };
  const bytes = workbook(["sku", "cantidad recibida"], [["SKU-1", 3], ["SKU-2", 2]]);
  const previewResponse = await handleCatalogRoute(importRequest(bytes, { mode: "add" }), env, {
    id: "admin-1", role: "admin", username: "admin",
  });
  const preview = await previewResponse.json();
  assert.equal(previewResponse.status, 201);
  assert.deepEqual(preview.preview_rows.map((row) => row.new_stock), [5, 6]);

  db.prepare("UPDATE products SET stock = 9 WHERE id = 'book-2'").run();
  const applied = await handleCatalogRoute(new Request(
    `https://pos.example/api/stock/import/${preview.import_id}/apply`,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirmation: `APLICAR ${preview.import_id}` }) },
  ), env, { id: "admin-1", role: "admin", username: "admin" });
  assert.equal(applied.status, 409);
  assert.equal(db.prepare("SELECT stock FROM products WHERE id = 'book-1'").get().stock, 2);
  assert.equal(db.prepare("SELECT stock FROM products WHERE id = 'book-2'").get().stock, 9);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM stock_history WHERE stock_import_id = ?").get(preview.import_id).count, 0);
  db.close();
});

test("Excel stock parser rejects formulas, duplicate products, and malformed workbooks", () => {
  assert.deepEqual(
    parseStockWorkbook(workbook(["SKU", "Existencias"], [["SKU-1", 0]])),
    [{ row_number: 2, sku: "SKU-1", barcode: null, quantity: 0 }],
  );
  assert.throws(
    () => parseStockWorkbook(workbook(["SKU", "Cantidad"], [["SKU-1", 5]], { formulaCell: true })),
    /no admite fórmulas/,
  );
  assert.throws(
    () => parseStockWorkbook(workbook(["SKU", "Stock"], [["SKU-1", 1], ["SKU-1", 2]])),
    /SKU repetido/,
  );
  assert.throws(() => parseStockWorkbook(new Uint8Array([0, 1, 2, 3])), /no parece un Excel/);
});
