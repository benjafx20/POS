import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { unzipSync, strFromU8 } from "fflate";
import { buildPdf, buildXlsx } from "../src/export-formats.js";

test("buildXlsx produce un libro OOXML válido con hojas, números y texto escapado", () => {
  const bytes = buildXlsx([
    { name: "Resumen", rows: [["Indicador", "Valor"], ["Total <neto> & IVA", 1190]] },
    { name: "Ventas/Detalle", rows: [["Ñandú", "café"]] },
  ]);
  const files = unzipSync(bytes);
  for (const name of ["[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"]) {
    assert.ok(files[name], `falta ${name}`);
  }
  const workbook = strFromU8(files["xl/workbook.xml"]);
  assert.match(workbook, /name="Resumen"/);
  assert.match(workbook, /name="Ventas Detalle"/, "los caracteres prohibidos en nombres de hoja se reemplazan");
  const sheet1 = strFromU8(files["xl/worksheets/sheet1.xml"]);
  assert.match(sheet1, /<c r="B2"><v>1190<\/v><\/c>/, "los números quedan como números");
  assert.match(sheet1, /Total &lt;neto&gt; &amp; IVA/);
  assert.match(sheet1, /<c r="A1" t="inlineStr" s="1">/, "la cabecera va en negrita");
  assert.match(strFromU8(files["xl/worksheets/sheet2.xml"]), /Ñandú/);
});

test("buildPdf genera un PDF con xref coherente, acentos en Latin-1 y paginación", () => {
  const rows = Array.from({ length: 120 }, (_, i) => [`SKU-${i}`, `Cuaderno (tapa) ñ ${i}`, i * 100]);
  const bytes = buildPdf({ title: "Reporte de prueba", subtitle: "Período", sections: [{ title: "Productos", headers: ["SKU", "Producto", "Precio"], numeric: [2], rows }] });
  const text = Buffer.from(bytes).toString("latin1");
  assert.ok(text.startsWith("%PDF-1.4"));
  assert.ok(text.trimEnd().endsWith("%%EOF"));
  const pageCount = Number(text.match(/\/Count (\d+)/)[1]);
  assert.ok(pageCount >= 3, "120 filas deben ocupar varias páginas");
  assert.match(text, /Página 1 de \d+/);
  assert.match(text, /Cuaderno \\\(tapa\\\) ñ 5/, "paréntesis escapados y ñ en un byte");
  const startxref = Number(text.match(/startxref\n(\d+)/)[1]);
  assert.equal(text.slice(startxref, startxref + 4), "xref");
  const offsets = [...text.slice(startxref).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
  offsets.forEach((offset, index) => assert.equal(text.slice(offset).match(/^(\d+) 0 obj/)[1], String(index + 1)));
});

test("las rutas de exportación Excel/PDF existen y la UI tiene sus botones", () => {
  const reports = readFileSync(new URL("../src/reports.js", import.meta.url), "utf8");
  assert.match(reports, /sales\\\/export\\\.\(xlsx\|pdf\)/);
  assert.match(reports, /inventory\\\/export\\\.\(xlsx\|pdf\)/);
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  for (const [kind, format] of [["sales", "xlsx"], ["sales", "pdf"], ["inventory", "xlsx"], ["inventory", "pdf"]]) {
    assert.match(html, new RegExp(`data-report-file="${kind}" data-format="${format}"`));
  }
});
