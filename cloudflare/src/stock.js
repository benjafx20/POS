export class StockPosError extends Error {
  constructor(message) {
    super(message);
    this.name = "StockPosError";
  }
}

const MAX_RESPONSE_BYTES = 256_000;

async function consultarLote(url, token, productos, fetcher) {
  let response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ items: productos.map(({ sku, barcode }) => ({ sku, barcode })) }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new StockPosError("No se pudo consultar el stock del POS.");
  }

  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new StockPosError("La respuesta de stock del POS es demasiado grande.");
  if (!response.ok) throw new StockPosError(`El POS respondió HTTP ${response.status} al consultar el stock.`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new StockPosError("El POS devolvió una respuesta de stock inválida.");
  }
  if (!Array.isArray(data?.results) || data.results.length !== productos.length) {
    throw new StockPosError("No se pudo obtener el stock actual del POS.");
  }

  return data.results.map((result, index) => {
    if (!result || result.index !== index || typeof result.found !== "boolean") {
      throw new StockPosError("El POS devolvió resultados de stock inconsistentes.");
    }
    if (result.found && (!Number.isSafeInteger(result.stock) || result.stock < 0 || typeof result.active !== "boolean")) {
      throw new StockPosError("El POS devolvió datos de stock inválidos.");
    }
    return result;
  });
}

export async function consultarStockPos(env, productos) {
  if (!env.POS_API_URL) return productos;
  if (!env.POS_INTEGRATION_TOKEN) throw new StockPosError("La integración de stock con el POS no está configurada.");

  let url;
  try {
    url = new URL(env.POS_API_URL);
  } catch {
    throw new StockPosError("La URL del POS no es válida.");
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new StockPosError("La URL del POS debe ser HTTPS y no incluir credenciales.");
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/integracion/stock`;
  url.search = "";
  url.hash = "";

  const enriched = productos.map((product) => {
    const sku = String(product.sku ?? "").trim();
    const barcode = String(product.codigo_barras ?? product.barcode ?? "").trim();
    return {
      ...product,
      stock: 0,
      stock_pos: null,
      stock_pos_verified: true,
      stock_pos_available: false,
      stock_pos_reason: sku || barcode ? "not_found" : "missing_identifier",
      _posSku: sku,
      _posBarcode: barcode,
    };
  });
  const indexes = enriched.flatMap((product, index) => product._posSku || product._posBarcode ? [index] : []);
  const fetcher = env.POS?.fetch ? env.POS.fetch.bind(env.POS) : fetch;

  for (let offset = 0; offset < indexes.length; offset += 100) {
    const batchIndexes = indexes.slice(offset, offset + 100);
    const results = await consultarLote(url, env.POS_INTEGRATION_TOKEN, batchIndexes.map((index) => ({
      sku: enriched[index]._posSku,
      barcode: enriched[index]._posBarcode,
    })), fetcher);
    results.forEach((result, resultIndex) => {
      const product = enriched[batchIndexes[resultIndex]];
      delete product._posSku;
      delete product._posBarcode;
      if (result.found) {
        product.stock_pos = result.stock;
        product.stock = result.active ? result.stock : 0;
        product.stock_pos_available = result.active;
        product.stock_pos_reason = result.active ? null : "inactive";
      } else {
        product.stock_pos_reason = result.reason || "not_found";
      }
    });
  }

  for (const product of enriched) {
    delete product._posSku;
    delete product._posBarcode;
  }
  return enriched;
}
