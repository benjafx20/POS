import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

// No existe un arnés de DOM que simule clics reales en este proyecto (ver tests/helpers/fake_dom_app.js:
// querySelector siempre devuelve un elemento nuevo, así que addEventListener no queda registrado). Por eso
// esta prueba solo verifica, de forma estática, que las tres piezas (botón, manejador y estilos) están
// presentes y conectadas por los mismos nombres. No reemplaza probar con una impresora real.
test("el botón «Imprimir boleta» existe en el diálogo y está conectado a su manejador", () => {
  assert.match(html, /<dialog id="receipt-dialog"/);
  assert.match(html, /<button id="print-receipt"[^>]*>Imprimir boleta<\/button>/);
});

test("el manejador del botón activa el modo de impresión y lo apaga después de imprimir", () => {
  assert.match(js, /\$\("#print-receipt"\)\.addEventListener\("click", \(\) => \{/);
  assert.match(js, /document\.body\.dataset\.printReceipt = "1";/);
  assert.match(js, /window\.print\(\);/);
  assert.match(js, /afterprint.*delete document\.body\.dataset\.printReceipt/s);
});

test("los estilos de impresión ocultan todo salvo la boleta y fijan un ancho de papel térmico", () => {
  assert.match(css, /body\[data-print-receipt\][^{]*#receipt-dialog[\s\S]*?width: var\(--receipt-width/);
  assert.match(css, /--receipt-width: 72mm/);
  assert.match(css, /@page \{ size: 80mm auto/);
});
