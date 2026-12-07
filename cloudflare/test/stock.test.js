import test from "node:test";
import assert from "node:assert/strict";
import { consultarStockPos, StockPosError } from "../src/stock.js";

test("sin URL configurada conserva los datos locales para desarrollo", async () => {
  const productos = [{ sku: "A", stock: 12 }];
  assert.equal(await consultarStockPos({}, productos), productos);
});

test("consulta el POS y distingue productos disponibles, inactivos y sin identificador", async () => {
  const llamadas = [];
  const POS = {
    async fetch(url, init) {
      llamadas.push({ url: String(url), init });
      return new Response(JSON.stringify({
        results: [
          { index: 0, found: true, active: true, stock: 4, price_clp: 500 },
          { index: 1, found: true, active: false, stock: 8, price_clp: 600 },
        ],
      }), { status: 200 });
    },
  };
  const productos = await consultarStockPos({
    POS_API_URL: "https://pos.example/base/",
    POS_INTEGRATION_TOKEN: "shared-token",
    POS,
  }, [
    { sku: "ACTIVO", stock: 99 },
    { codigo_barras: "123456", stock: 88 },
    { stock: 77 },
  ]);

  assert.equal(llamadas.length, 1);
  assert.equal(llamadas[0].url, "https://pos.example/base/api/integracion/stock");
  assert.equal(llamadas[0].init.headers.Authorization, "Bearer shared-token");
  assert.deepEqual(JSON.parse(llamadas[0].init.body), {
    items: [{ sku: "ACTIVO", barcode: "" }, { sku: "", barcode: "123456" }],
  });
  assert.deepEqual(productos.map(({ stock, stock_pos, stock_pos_available, stock_pos_reason }) => ({
    stock, stock_pos, stock_pos_available, stock_pos_reason,
  })), [
    { stock: 4, stock_pos: 4, stock_pos_available: true, stock_pos_reason: null },
    { stock: 0, stock_pos: 8, stock_pos_available: false, stock_pos_reason: "inactive" },
    { stock: 0, stock_pos: null, stock_pos_available: false, stock_pos_reason: "missing_identifier" },
  ]);
});

test("no oculta fallos de configuración o autenticación del POS", async () => {
  await assert.rejects(
    consultarStockPos({ POS_API_URL: "https://pos.example" }, [{ sku: "A" }]),
    StockPosError,
  );
  await assert.rejects(
    consultarStockPos({
      POS_API_URL: "https://pos.example",
      POS_INTEGRATION_TOKEN: "wrong-token",
      POS: { fetch: async () => new Response(JSON.stringify({ detalle: "No autorizado." }), { status: 401 }) },
    }, [{ sku: "A" }]),
    /POS respondió HTTP 401/,
  );
});
