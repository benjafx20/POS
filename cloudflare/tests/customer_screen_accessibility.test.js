import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (name) => fs.readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8");

test("the POS keeps its demo-data note in inventory rather than a global test banner", () => {
  const html = read("index.html");
  assert.doesNotMatch(html, /test-mode-banner|Modo de prueba/i);
  assert.match(html, /id="app-panel-inventario"[\s\S]*?Inventario de demostración:[\s\S]*?simulados/i);
});

test("the customer screen declares its language and a polite live region for screen readers", () => {
  const html = read("customer-screen.html");
  assert.match(html, /<html lang="es">/);
  assert.match(html, /id="screen-announcer"[^>]*aria-live="polite"/);
  assert.match(html, /id="screen-reconnecting"[^>]*role="status"/);
  assert.match(read("customer-screen.css"), /\.sr-only\s*\{/);
});

test("state changes are announced without repeating the same message", () => {
  const js = read("customer-screen.js");
  assert.match(js, /announce\(type, state\)/);
  assert.match(js, /if \(text === lastAnnouncement\) return;/);
  for (const phrase of ["Total a pagar", "Compra pausada", "Gracias por su compra"]) assert.ok(js.includes(phrase), phrase);
});

test("the cashier can sort recent sales and understand customer-screen and discount behavior", () => {
  const html = read("index.html");
  const app = read("app.js");
  assert.match(html, /La pantalla cliente muestra el carrito y el total en vivo/);
  assert.match(html, /Se abre en otra ventana, se sincroniza sola/);
  assert.match(html, /“Excluir de descuentos” mantiene esa línea a su precio normal/);
  for (const option of ["newest", "oldest", "amount-high", "amount-low", "cashier"]) {
    assert.match(html, new RegExp(`<option value="${option}">`));
  }
  assert.match(app, /function renderSaleHistory\(\)/);
  assert.match(app, /sort === "amount-high"/);
  assert.match(app, /sort === "cashier"/);
});

test("the cart can wrap controls without expanding past its panel", () => {
  const css = read("styles.css");
  assert.match(css, /\.workspace > \.card\s*\{\s*min-width:\s*0/);
  assert.match(css, /\.cart-line\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.quantity-controls\s*\{[^}]*flex-wrap:\s*wrap/);
});
