import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadApp } from "./helpers/fake_dom_app.js";

const products = JSON.stringify([
  { id: 1, sku: "LIB-001", barcode: "9780000000017", name: "Cuaderno", stock: 5 },
  { id: 2, sku: "LIB-0011", barcode: "", name: "Cuaderno chico", stock: 5 },
]);

test("Enter en el buscador elige el producto cuyo SKU o código coincide exacto", () => {
  const { run } = loadApp();
  assert.equal(run(`exactProductMatch(${products}, "lib-001")?.id`), 1);
  assert.equal(run(`exactProductMatch(${products}, " 9780000000017 ")?.id`), 1);
});

test("sin coincidencia exacta solo agrega si hay un único resultado", () => {
  const { run } = loadApp();
  assert.equal(run(`exactProductMatch(${products}, "cuaderno")`), null);
  assert.equal(run(`exactProductMatch([{ id: 9, sku: "X", stock: 1 }], "algo")?.id`), 9);
  assert.equal(run(`exactProductMatch([], "algo")`), null);
});

test("los atajos son los de la referencia y F4 no cobra por sí solo", () => {
  const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(js, /event\.key === "F2" \|\| ctrlK/);
  assert.match(js, /event\.key === "F4" && cashierScreenActive\(\)\) \{\s*event\.preventDefault\(\);\s*goToPayment\(\);/);
  const goToPayment = js.slice(js.indexOf("function goToPayment"), js.indexOf("$(\"#product-query\").addEventListener(\"keydown\""));
  assert.doesNotMatch(goToPayment, /checkout\(\)|\.click\(\)/);
});
