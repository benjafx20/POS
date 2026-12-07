// Compara el reparto de descuentos de src/pricing.js con una traducción directa de
// apps/ventas/descuentos.py (POS de referencia): regla automática de mayor % por categoría/marca,
// luego descuento general sobre el saldo, repartido por restos mayores (desempate por id) sin perder pesos.
import test from "node:test";
import assert from "node:assert/strict";
import { calculateSaleQuote } from "../src/pricing.js";

const halfUp = (n, d) => { const q = n / d; return (n % d) * 2n >= d ? q + 1n : q; };

function referenceQuote(lines, rules, { pctBp = 0, amount = null, excluded = new Set() }) {
  const ordered = [...rules].sort((a, b) => b.percentage_bp - a.percentage_bp || a.id - b.id);
  const auto = [], bases = [], autoPct = [];
  for (const line of lines) {
    const rule = ordered.find((r) => (r.scope === "CATEGORY" && r.category_id === line.category_id)
      || (r.scope === "BRAND" && r.brand_id === line.brand_id));
    const omitted = excluded.has(line.id);
    const monto = rule && !omitted ? Number(halfUp(BigInt(line.subtotal) * BigInt(rule.percentage_bp), 10000n)) : 0;
    auto.push(monto);
    autoPct.push(rule && !omitted ? rule.percentage_bp : 0);
    bases.push(omitted ? 0 : line.subtotal - monto);
  }
  const sumBase = bases.reduce((a, b) => a + b, 0);
  const general = amount != null ? amount : Number(halfUp(BigInt(sumBase) * BigInt(pctBp), 10000n));
  if (general > sumBase) return null;
  const floors = bases.map((b) => (sumBase ? Math.floor((general * b) / sumBase) : 0));
  const rest = bases.map((b, i) => (sumBase ? (BigInt(general) * BigInt(b)) % BigInt(sumBase) : 0n));
  let missing = general - floors.reduce((a, b) => a + b, 0);
  const order = lines.map((_, i) => i).sort((a, b) => (rest[b] > rest[a] ? 1 : rest[b] < rest[a] ? -1 : String(lines[a].id) < String(lines[b].id) ? -1 : 1));
  for (const i of order) { if (missing <= 0) break; floors[i] += 1; missing -= 1; }
  return lines.map((line, i) => auto[i] + floors[i]);
}

function rng(seed) { let s = seed; return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; }

test("el reparto de descuentos coincide con el POS de referencia en 2.000 carritos aleatorios", () => {
  for (let seed = 1; seed <= 2000; seed += 1) {
    const r = rng(seed);
    const n = 1 + Math.floor(r() * 6);
    const products = Array.from({ length: n }, (_, i) => ({
      id: `p${String(i).padStart(2, "0")}`, price_clp: 1 + Math.floor(r() * 20000), stock: 99, version: 1,
      category_id: `c${Math.floor(r() * 3)}`, brand_id: `b${Math.floor(r() * 3)}`,
    }));
    const cart = products.map((p) => ({ product_id: p.id, quantity: 1 + Math.floor(r() * 5) }));
    const rules = [
      { id: 1, active: 1, scope: "CATEGORY", category_id: "c0", percentage_bp: 1000 + Math.floor(r() * 2000), name: "Cat" },
      { id: 2, active: 1, scope: "BRAND", brand_id: "b1", percentage_bp: 500 + Math.floor(r() * 3000), name: "Marca" },
      { id: 3, active: 1, scope: "GENERAL", percentage_bp: 333 + Math.floor(r() * 2000), name: "General" },
    ];
    const excludedIds = products.filter(() => r() < 0.15).map((p) => p.id);
    const mode = Math.floor(r() * 3);
    const discounts = { excluded_product_ids: excludedIds };
    const refOptions = { excluded: new Set(excludedIds) };
    if (mode === 1) { discounts.general_rule_id = 3; refOptions.pctBp = rules[2].percentage_bp; }
    if (mode === 2) { const amt = Math.floor(r() * 5000); discounts.amount = String(amt); refOptions.amount = amt; }
    const refLines = products.map((p, i) => ({ id: p.id, subtotal: p.price_clp * cart[i].quantity, category_id: p.category_id, brand_id: p.brand_id }));
    const expected = referenceQuote(refLines, rules, refOptions);
    if (expected === null) {
      assert.throws(() => calculateSaleQuote({ cart, products, discountRules: rules, discounts, isAdmin: true }), `semilla ${seed}`);
      continue;
    }
    const quote = calculateSaleQuote({ cart, products, discountRules: rules, discounts, isAdmin: true });
    assert.deepEqual(quote.items.map((item) => item.discount_clp), expected, `semilla ${seed}`);
    assert.equal(quote.discount_clp, expected.reduce((a, b) => a + b, 0));
    assert.equal(quote.total_clp, quote.subtotal_clp - quote.discount_clp);
  }
});
