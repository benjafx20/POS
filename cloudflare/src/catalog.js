import { recordAudit } from "./audit.js";
import { parseStockWorkbook } from "./xlsx-stock.js";

const MAX_PRODUCT_PRICE = 9_000_000_000;
const MAX_STOCK = 2_147_483_647;
const MAX_IMPORT_ROWS = 100;
const MAX_STOCK_IMPORT_BYTES = 5 * 1024 * 1024;
const MAX_STOCK_IMPORT_ROWS = 950;
const IMPORT_TTL_SECONDS = 15 * 60;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const fail = (status, detail) => json({ detalle: detail }, status);
const nowSeconds = () => Math.floor(Date.now() / 1000);
const owns = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(request) {
  try {
    const reader = request.body?.getReader();
    if (!reader) throw new Error("empty_body");
    const chunks = [];
    let length = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 550_000) {
        await reader.cancel();
        throw httpError(413, "El cuerpo supera el límite permitido.");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw httpError(error.status || 400, error.status ? error.message : "El cuerpo JSON no es válido.");
  }
}

export function parseCatalogCsv(source) {
  if (typeof source !== "string" || source.length === 0 || source.length > 500_000) {
    throw new Error("El CSV está vacío o supera el límite de 500 KB.");
  }
  source = source.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let quoteClosed = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
          quoteClosed = true;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (quoteClosed && character !== "," && character !== "\n" && character !== "\r") {
      throw new Error("El CSV contiene texto después de una comilla de cierre.");
    }
    if (character === '"' && field.length === 0 && !quoteClosed) {
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
      quoteClosed = false;
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      if (row.some((value) => value.trim() !== "")) rows.push(row);
      row = [];
      field = "";
      quoteClosed = false;
      if (character === "\r" && source[index + 1] === "\n") index += 1;
    } else if (character === '"') {
      throw new Error("El CSV contiene comillas fuera de un campo entrecomillado.");
    } else {
      field += character;
    }
  }
  if (quoted) throw new Error("El CSV contiene un campo entrecomillado sin cerrar.");
  row.push(field);
  if (row.some((value) => value.trim() !== "")) rows.push(row);
  if (rows.length < 2) throw new Error("El CSV debe incluir encabezados y al menos un producto.");
  const headers = rows[0].map((value) => value.trim());
  const required = [
    "sku", "barcode", "category", "brand", "supplier", "name", "description",
    "cost_price_clp", "sale_price_clp", "current_stock", "minimum_stock", "active",
  ];
  if (new Set(headers).size !== headers.length || required.some((header) => !headers.includes(header)) ||
      headers.some((header) => !required.includes(header))) {
    throw new Error(`El CSV requiere exactamente estas columnas: ${required.join(", ")}.`);
  }
  if (rows.length - 1 > MAX_IMPORT_ROWS) throw new Error(`Cada importación admite hasta ${MAX_IMPORT_ROWS} productos.`);
  return rows.slice(1).map((cells, rowIndex) => {
    if (cells.length !== headers.length) throw new Error(`La fila ${rowIndex + 2} tiene una cantidad de columnas inválida.`);
    return Object.fromEntries(headers.map((header, index) => [header, cells[index].trim()]));
  });
}

function requiredText(value, label, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw httpError(400, `${label} es obligatorio y no puede superar ${maxLength} caracteres.`);
  }
  return value.trim();
}

function optionalCode(value, label) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > 100) {
    throw httpError(400, `${label} no puede superar 100 caracteres.`);
  }
  return value.trim() || null;
}

function integer(value, label, { maximum = MAX_PRODUCT_PRICE, minimum = 0 } = {}) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw httpError(400, `${label} debe ser un entero entre ${minimum} y ${maximum}.`);
  }
  return value;
}

function csvInteger(value, label, rowNumber, maximum) {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`La fila ${rowNumber}: ${label} debe contener un entero explícito.`);
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > maximum) {
    throw new Error(`La fila ${rowNumber}: ${label} excede el máximo permitido.`);
  }
  return number;
}

function csvActive(value, rowNumber) {
  if (value === "true" || value === "1") return 1;
  if (value === "false" || value === "0") return 0;
  throw new Error(`La fila ${rowNumber}: active debe ser true o false.`);
}

function nullableId(value, label) {
  if (value == null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > 100) {
    throw httpError(400, `${label} no es válido.`);
  }
  return value.trim();
}

async function requireActiveReference(db, table, id, label, unchangedId = null) {
  if (!id || id === unchangedId) return;
  const record = await db.prepare(`SELECT id FROM ${table} WHERE id = ? AND active = 1`).bind(id).first();
  if (!record) throw httpError(400, `${label} no existe o está inactivo.`);
}

function validateProductBody(body, existing = null) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "El producto no es válido.");
  const get = (key) => owns(body, key) ? body[key] : existing?.[key];
  const sku = optionalCode(get("sku"), "SKU");
  const barcode = optionalCode(get("barcode"), "Código de barras");
  if (!sku && !barcode) throw httpError(400, "Se requiere SKU o código de barras.");
  const name = requiredText(get("name"), "Nombre", 180);
  const descriptionValue = get("description");
  if (descriptionValue != null && typeof descriptionValue !== "string") throw httpError(400, "La descripción no es válida.");
  const description = String(descriptionValue ?? "").trim();
  if (description.length > 2000) throw httpError(400, "La descripción no puede superar 2.000 caracteres.");
  const costPrice = integer(get("cost_price_clp"), "El costo");
  const salePrice = integer(get("sale_price_clp"), "El precio de venta");
  const minimumStock = integer(get("minimum_stock"), "El stock mínimo", { maximum: MAX_STOCK });
  const currentStock = owns(body, "current_stock")
    ? integer(body.current_stock, "El stock actual", { maximum: MAX_STOCK })
    : existing?.current_stock;
  if (currentStock === undefined) throw httpError(400, "El stock actual es obligatorio al crear un producto.");
  const activeValue = get("active");
  if (typeof activeValue !== "boolean" && activeValue !== 0 && activeValue !== 1) {
    throw httpError(400, "El estado activo debe ser explícito.");
  }
  return {
    sku,
    barcode,
    name,
    description,
    category_id: nullableId(get("category_id"), "La categoría"),
    brand_id: nullableId(get("brand_id"), "La marca"),
    supplier_id: nullableId(get("supplier_id"), "El proveedor"),
    cost_price_clp: costPrice,
    sale_price_clp: salePrice,
    current_stock: currentStock,
    minimum_stock: minimumStock,
    active: activeValue ? 1 : 0,
  };
}

async function createProduct(request, env, staff) {
  const body = await readJson(request);
  let product;
  try {
    product = validateProductBody(body);
    await requireActiveReference(env.DB, "categories", product.category_id, "La categoría");
    await requireActiveReference(env.DB, "brands", product.brand_id, "La marca");
    await requireActiveReference(env.DB, "suppliers", product.supplier_id, "El proveedor");
  } catch (error) {
    return fail(error.status || 400, error.message);
  }
  let reason;
  try {
    reason = requiredText(body.stock_reason, "El motivo/fuente del stock inicial", 250);
  } catch (error) {
    return fail(error.status || 400, error.message);
  }
  const id = crypto.randomUUID();
  const mutationToken = crypto.randomUUID();
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO products (id, sku, barcode, name, description, category_id, brand_id, supplier_id, cost_price_clp, price_clp, stock, minimum_stock, active, mutation_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)",
      ).bind(id, product.sku, product.barcode, product.name, product.description, product.category_id, product.brand_id, product.supplier_id, product.cost_price_clp, product.sale_price_clp, product.minimum_stock, product.active, mutationToken),
      env.DB.prepare(
        "INSERT INTO stock_history (operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) VALUES (?, ?, ?, 'initial', 0, ?, ?)",
      ).bind(`product-create:${id}`, id, staff.id, product.current_stock, reason),
      env.DB.prepare(
        "INSERT INTO price_history (product_id, changed_by, previous_cost_clp, new_cost_clp, previous_sale_clp, new_sale_clp, reason) VALUES (?, ?, NULL, ?, NULL, ?, ?)",
      ).bind(id, staff.id, product.cost_price_clp, product.sale_price_clp, "Alta inicial de producto"),
    ]);
  } catch {
    return fail(409, "No se pudo crear el producto. Verifica SKU, código de barras y referencias duplicadas.");
  }
  return json({ ...(await loadProduct(env.DB, id)), created: true }, 201);
}

async function updateProduct(request, env, staff, id) {
  const existing = await env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(id).first();
  if (!existing) return fail(404, "Producto no encontrado.");
  const body = await readJson(request);
  let product;
  try {
    product = validateProductBody(body, {
      sku: existing.sku,
      barcode: existing.barcode,
      name: existing.name,
      description: existing.description,
      category_id: existing.category_id,
      brand_id: existing.brand_id,
      supplier_id: existing.supplier_id,
      cost_price_clp: existing.cost_price_clp,
      sale_price_clp: existing.price_clp,
      current_stock: existing.stock,
      minimum_stock: existing.minimum_stock,
      active: existing.active,
    });
    await requireActiveReference(env.DB, "categories", product.category_id, "La categoría", existing.category_id);
    await requireActiveReference(env.DB, "brands", product.brand_id, "La marca", existing.brand_id);
    await requireActiveReference(env.DB, "suppliers", product.supplier_id, "El proveedor", existing.supplier_id);
  } catch (error) {
    return fail(error.status || 400, error.message);
  }
  const stockChanged = product.current_stock !== existing.stock;
  const priceChanged = product.cost_price_clp !== existing.cost_price_clp || product.sale_price_clp !== existing.price_clp;
  let reason = String(body.reason ?? "").trim();
  if ((stockChanged || priceChanged) && !reason) return fail(400, "Indica el motivo del ajuste de stock o precio.");
  if (reason.length > 250) return fail(400, "El motivo no puede superar 250 caracteres.");
  const mutationToken = crypto.randomUUID();
  const statements = [
    env.DB.prepare(
      "UPDATE products SET sku = ?, barcode = ?, name = ?, description = ?, category_id = ?, brand_id = ?, supplier_id = ?, cost_price_clp = ?, price_clp = ?, minimum_stock = ?, active = ?, version = version + 1, mutation_token = ? WHERE id = ? AND version = ?",
    ).bind(product.sku, product.barcode, product.name, product.description, product.category_id, product.brand_id, product.supplier_id, product.cost_price_clp, product.sale_price_clp, product.minimum_stock, product.active, mutationToken, id, existing.version),
  ];
  if (stockChanged) {
    statements.push(env.DB.prepare(
      "INSERT INTO stock_history (operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) SELECT ?, id, ?, 'adjustment', stock, ?, ? FROM products WHERE id = ? AND mutation_token = ?",
    ).bind(`adjust:${mutationToken}`, staff.id, product.current_stock, reason, id, mutationToken));
  }
  if (priceChanged) {
    statements.push(env.DB.prepare(
      "INSERT INTO price_history (product_id, changed_by, previous_cost_clp, new_cost_clp, previous_sale_clp, new_sale_clp, reason) SELECT id, ?, ?, ?, ?, ?, ? FROM products WHERE id = ? AND mutation_token = ?",
    ).bind(staff.id, existing.cost_price_clp, product.cost_price_clp, existing.price_clp, product.sale_price_clp, reason, id, mutationToken));
  }
  try {
    await env.DB.batch(statements);
  } catch {
    return fail(409, "El producto cambió durante la edición o el stock dejó de coincidir. Recarga y vuelve a intentar.");
  }
  const saved = await env.DB.prepare("SELECT * FROM products WHERE id = ?").bind(id).first();
  if (!saved || saved.mutation_token !== mutationToken) return fail(409, "El producto cambió durante la edición. Recarga y vuelve a intentar.");
  if (priceChanged) {
    await recordAudit(env.DB, request, staff, "ajuste_precios", id, {
      sku: saved.sku,
      nombre: saved.name,
      costo_anterior: existing.cost_price_clp,
      costo_nuevo: product.cost_price_clp,
      venta_anterior: existing.price_clp,
      venta_nueva: product.sale_price_clp,
      regla: "Edición individual de producto",
      productos_afectados: 1,
    });
  }
  return json(await loadProduct(env.DB, id));
}

async function loadProduct(db, id) {
  return db.prepare(
    "SELECT products.id, products.sku, products.barcode, products.name, products.description, products.category_id, categories.name AS category, products.brand_id, brands.name AS brand, products.supplier_id, suppliers.name AS supplier, products.cost_price_clp, products.price_clp AS sale_price_clp, products.stock AS current_stock, products.minimum_stock, products.active, products.version, products.image_key FROM products LEFT JOIN categories ON categories.id = products.category_id LEFT JOIN brands ON brands.id = products.brand_id LEFT JOIN suppliers ON suppliers.id = products.supplier_id WHERE products.id = ?",
  ).bind(id).first();
}

async function listProducts(request, env, staff) {
  const url = new URL(request.url);
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  const admin = staff.role === "admin";
  if (query.length < 2 && !admin) return json({ results: [] });
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const activeFilter = admin && url.searchParams.get("include_inactive") === "true" ? "" : "AND products.active = 1";
  const queryFilter = query.length >= 2
    ? "AND (products.name LIKE ? ESCAPE '\\' COLLATE NOCASE OR products.description LIKE ? ESCAPE '\\' COLLATE NOCASE OR products.sku LIKE ? ESCAPE '\\' COLLATE NOCASE OR products.barcode LIKE ? ESCAPE '\\' COLLATE NOCASE OR categories.name LIKE ? ESCAPE '\\' COLLATE NOCASE OR brands.name LIKE ? ESCAPE '\\' COLLATE NOCASE OR suppliers.name LIKE ? ESCAPE '\\' COLLATE NOCASE)"
    : "";
  const bindings = query.length >= 2 ? Array(7).fill(pattern) : [];
  // Filtro por categoría (solo administración): lo usa la edición de precios en tabla.
  const categoryId = admin ? (url.searchParams.get("category_id") ?? "").trim().slice(0, 100) : "";
  const categoryFilter = categoryId ? "AND products.category_id = ?" : "";
  if (categoryId) bindings.push(categoryId);
  const fields = admin
    ? "products.id, products.sku, products.barcode, products.name, products.description, products.category_id, categories.name AS category, products.brand_id, brands.name AS brand, products.supplier_id, suppliers.name AS supplier, products.cost_price_clp, products.price_clp, products.price_clp AS sale_price_clp, products.stock, products.stock AS current_stock, products.minimum_stock, products.active, products.image_key"
    : "products.id, products.sku, products.barcode, products.name, products.price_clp, products.stock, products.image_key";
  const { results } = await env.DB.prepare(
    `SELECT ${fields} FROM products LEFT JOIN categories ON categories.id = products.category_id LEFT JOIN brands ON brands.id = products.brand_id LEFT JOIN suppliers ON suppliers.id = products.supplier_id WHERE 1 = 1 ${activeFilter} ${queryFilter} ${categoryFilter} ORDER BY products.name COLLATE NOCASE LIMIT 100`,
  ).bind(...bindings).all();
  return json({ results: results ?? [] });
}

const LOOKUP_TABLES = {
  categories: "categories",
  brands: "brands",
  suppliers: "suppliers",
};

async function lookupRoute(request, env, staff, path, method) {
  const match = path.match(/^\/api\/(categories|brands|suppliers)(?:\/([^/]+))?$/);
  if (!match) return null;
  const table = LOOKUP_TABLES[match[1]];
  const id = match[2] ? decodeURIComponent(match[2]) : null;
  if (method === "GET" && !id) {
    const activeOnly = staff.role === "admin" ? "" : "WHERE active = 1";
    const { results } = await env.DB.prepare(`SELECT id, name, active FROM ${table} ${activeOnly} ORDER BY name COLLATE NOCASE`).all();
    return json({ results: results ?? [] });
  }
  if (staff.role !== "admin") return fail(403, "Solo administración puede gestionar el catálogo.");
  if (method === "POST" && !id) {
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "El elemento no es válido.");
    let name;
    try { name = requiredText(body?.name, "El nombre", 120); } catch (error) { return fail(error.status || 400, error.message); }
    try {
      const newId = crypto.randomUUID();
      await env.DB.prepare(`INSERT INTO ${table} (id, name) VALUES (?, ?)`).bind(newId, name).run();
      return json({ id: newId, name, active: 1 }, 201);
    } catch {
      return fail(409, "Ya existe un elemento con ese nombre.");
    }
  }
  if ((method === "PATCH" || method === "PUT") && id) {
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "El cambio del elemento no es válido.");
    const current = await env.DB.prepare(`SELECT id, name, active FROM ${table} WHERE id = ?`).bind(id).first();
    if (!current) return fail(404, "Elemento no encontrado.");
    const name = owns(body, "name") ? requiredText(body.name, "El nombre", 120) : current.name;
    const active = owns(body, "active") ? (body.active === true || body.active === 1 ? 1 : body.active === false || body.active === 0 ? 0 : null) : current.active;
    if (active == null) return fail(400, "El estado activo no es válido.");
    try {
      await env.DB.prepare(`UPDATE ${table} SET name = ?, active = ? WHERE id = ?`).bind(name, active, id).run();
      return json({ id, name, active });
    } catch {
      return fail(409, "Ya existe un elemento con ese nombre.");
    }
  }
  if (method === "DELETE" && id) {
    const result = await env.DB.prepare(`UPDATE ${table} SET active = 0 WHERE id = ?`).bind(id).run();
    return result.meta?.changes ? json({ id, active: 0 }) : fail(404, "Elemento no encontrado.");
  }
  return fail(405, "Método no permitido.");
}

async function lookupNames(db, table) {
  const { results } = await db.prepare(`SELECT id, name FROM ${table} WHERE active = 1`).all();
  return new Map((results ?? []).map((item) => [item.name.toLocaleLowerCase(), item.id]));
}

async function productsForCodes(db, column, values) {
  const result = new Map();
  const unique = [...new Set(values.filter(Boolean))];
  for (let index = 0; index < unique.length; index += 80) {
    const chunk = unique.slice(index, index + 80);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db.prepare(`SELECT id, sku, barcode, name, stock, cost_price_clp, price_clp, version FROM products WHERE ${column} IN (${placeholders})`).bind(...chunk).all();
    for (const product of results ?? []) result.set(product[column], product);
  }
  return result;
}

function normalizeImportRow(row, rowNumber, references) {
  const sku = row.sku;
  const barcode = row.barcode;
  if (!sku && !barcode) throw new Error(`La fila ${rowNumber}: se requiere SKU o código de barras.`);
  if (sku.length > 100 || barcode.length > 100) throw new Error(`La fila ${rowNumber}: el SKU/código de barras es demasiado largo.`);
  if (!row.name || row.name.length > 180) throw new Error(`La fila ${rowNumber}: nombre obligatorio (máximo 180 caracteres).`);
  if (row.description.length > 2000) throw new Error(`La fila ${rowNumber}: descripción demasiado larga.`);
  const categoryId = row.category ? references.categories.get(row.category.toLocaleLowerCase()) : null;
  const brandId = row.brand ? references.brands.get(row.brand.toLocaleLowerCase()) : null;
  const supplierId = row.supplier ? references.suppliers.get(row.supplier.toLocaleLowerCase()) : null;
  if (row.category && !categoryId) throw new Error(`La fila ${rowNumber}: la categoría "${row.category}" no existe o está inactiva.`);
  if (row.brand && !brandId) throw new Error(`La fila ${rowNumber}: la marca "${row.brand}" no existe o está inactiva.`);
  if (row.supplier && !supplierId) throw new Error(`La fila ${rowNumber}: el proveedor "${row.supplier}" no existe o está inactivo.`);
  return {
    sku: sku || null,
    barcode: barcode || null,
    name: row.name,
    description: row.description,
    category_id: categoryId,
    brand_id: brandId,
    supplier_id: supplierId,
    cost_price_clp: csvInteger(row.cost_price_clp, "cost_price_clp", rowNumber, MAX_PRODUCT_PRICE),
    sale_price_clp: csvInteger(row.sale_price_clp, "sale_price_clp", rowNumber, MAX_PRODUCT_PRICE),
    current_stock: csvInteger(row.current_stock, "current_stock", rowNumber, MAX_STOCK),
    minimum_stock: csvInteger(row.minimum_stock, "minimum_stock", rowNumber, MAX_STOCK),
    active: csvActive(row.active, rowNumber),
  };
}

export function normalizeCatalogRows(sourceRows, references) {
  const normalized = [];
  const seenSkus = new Set();
  const seenBarcodes = new Set();
  for (let index = 0; index < sourceRows.length; index += 1) {
    const rowNumber = index + 2;
    const item = normalizeImportRow(sourceRows[index], rowNumber, references);
    if (item.sku && seenSkus.has(item.sku)) throw new Error(`La fila ${rowNumber}: SKU repetido dentro del CSV.`);
    if (item.barcode && seenBarcodes.has(item.barcode)) throw new Error(`La fila ${rowNumber}: código de barras repetido dentro del CSV.`);
    if (item.sku) seenSkus.add(item.sku);
    if (item.barcode) seenBarcodes.add(item.barcode);
    normalized.push(item);
  }
  return normalized;
}

async function previewCatalogImport(request, env, staff) {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "La importación no es válida.");
  if (body.stock_verified !== true) return fail(400, "Confirma que cada stock proviene de un conteo/fuente separada y verificada.");
  let sourceReference;
  try {
    sourceReference = requiredText(body.source_reference, "La referencia de la fuente verificada", 160);
  } catch (error) {
    return fail(error.status || 400, error.message);
  }
  let sourceRows;
  try {
    sourceRows = parseCatalogCsv(body.csv);
  } catch (error) {
    return fail(400, error.message);
  }
  const references = {
    categories: await lookupNames(env.DB, "categories"),
    brands: await lookupNames(env.DB, "brands"),
    suppliers: await lookupNames(env.DB, "suppliers"),
  };
  let normalized;
  const seenProducts = new Set();
  try {
    normalized = normalizeCatalogRows(sourceRows, references);
  } catch (error) {
    return fail(400, error.message);
  }
  const [bySku, byBarcode] = await Promise.all([
    productsForCodes(env.DB, "sku", normalized.map((item) => item.sku)),
    productsForCodes(env.DB, "barcode", normalized.map((item) => item.barcode)),
  ]);
  const stagedRows = [];
  let creates = 0;
  let updates = 0;
  let stockChanges = 0;
  for (const item of normalized) {
    const skuProduct = item.sku ? bySku.get(item.sku) : null;
    const barcodeProduct = item.barcode ? byBarcode.get(item.barcode) : null;
    if (skuProduct && barcodeProduct && skuProduct.id !== barcodeProduct.id) {
      return fail(409, `El SKU ${item.sku} y el código ${item.barcode} corresponden a productos distintos.`);
    }
    const existing = skuProduct || barcodeProduct;
    const productId = existing?.id ?? crypto.randomUUID();
    if (seenProducts.has(productId)) return fail(409, "Dos filas del CSV apuntan al mismo producto.");
    seenProducts.add(productId);
    if (existing) updates += 1;
    else creates += 1;
    if ((existing?.stock ?? 0) !== item.current_stock) stockChanges += 1;
    stagedRows.push({
      ...item,
      product_id: productId,
      previous_stock: existing?.stock ?? 0,
      previous_cost_clp: existing?.cost_price_clp ?? null,
      previous_sale_clp: existing?.price_clp ?? null,
      previous_version: existing?.version ?? null,
      is_new: existing ? 0 : 1,
    });
  }

  const importId = crypto.randomUUID();
  const statements = [
    env.DB.prepare(
      "INSERT INTO catalog_imports (id, created_by, source_reference, status, expires_at) VALUES (?, ?, ?, 'previewed', ?)",
    ).bind(importId, staff.id, sourceReference, nowSeconds() + IMPORT_TTL_SECONDS),
    ...stagedRows.map((row) => env.DB.prepare(
      "INSERT INTO catalog_import_rows (import_id, product_id, sku, barcode, name, description, category_id, brand_id, supplier_id, cost_price_clp, sale_price_clp, previous_cost_clp, previous_sale_clp, previous_stock, current_stock, minimum_stock, active, previous_version, is_new) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(importId, row.product_id, row.sku, row.barcode, row.name, row.description, row.category_id, row.brand_id, row.supplier_id, row.cost_price_clp, row.sale_price_clp, row.previous_cost_clp, row.previous_sale_clp, row.previous_stock, row.current_stock, row.minimum_stock, row.active, row.previous_version, row.is_new)),
  ];
  try {
    await env.DB.batch(statements);
  } catch {
    return fail(409, "No se pudo guardar la vista previa; verifica códigos duplicados y vuelve a generarla.");
  }
  return json({
    import_id: importId,
    expires_in_seconds: IMPORT_TTL_SECONDS,
    source_reference: sourceReference,
    rows: stagedRows.length,
    creates,
    updates,
    stock_changes: stockChanges,
    requires_confirmation: `APLICAR ${importId}`,
  }, 201);
}

async function applyCatalogImport(request, env, staff, importId) {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "La confirmación no es válida.");
  if (body.confirmation !== `APLICAR ${importId}`) return fail(400, "La confirmación no coincide; no se modificó el catálogo.");
  const catalogImport = await env.DB.prepare(
    "SELECT id, created_by, source_reference, status, expires_at FROM catalog_imports WHERE id = ? AND created_by = ?",
  ).bind(importId, staff.id).first();
  if (!catalogImport) return fail(404, "Vista previa no encontrada.");
  if (catalogImport.status === "applied") return json({ import_id: importId, status: "applied", idempotent: true });
  if (catalogImport.status !== "previewed" || catalogImport.expires_at <= nowSeconds()) {
    return fail(409, "La vista previa expiró o ya no está disponible. Genera otra.");
  }
  const { results: rows } = await env.DB.prepare("SELECT * FROM catalog_import_rows WHERE import_id = ? ORDER BY product_id").bind(importId).all();
  if (!rows?.length) return fail(409, "La vista previa está vacía.");
  const statements = [
    env.DB.prepare(
      "UPDATE catalog_imports SET status = 'applying' WHERE id = ? AND created_by = ? AND status = 'previewed' AND expires_at > ?",
    ).bind(importId, staff.id, nowSeconds()),
  ];
  for (const row of rows) {
    statements.push(env.DB.prepare(
      "INSERT INTO products (id, sku, barcode, name, description, category_id, brand_id, supplier_id, cost_price_clp, price_clp, stock, minimum_stock, active, version, mutation_token) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ? WHERE EXISTS (SELECT 1 FROM catalog_imports WHERE id = ? AND status = 'applying') ON CONFLICT(id) DO UPDATE SET sku = excluded.sku, barcode = excluded.barcode, name = excluded.name, description = excluded.description, category_id = excluded.category_id, brand_id = excluded.brand_id, supplier_id = excluded.supplier_id, cost_price_clp = excluded.cost_price_clp, price_clp = excluded.price_clp, minimum_stock = excluded.minimum_stock, active = excluded.active, version = products.version + 1, mutation_token = excluded.mutation_token WHERE products.version = ?",
    ).bind(row.product_id, row.sku, row.barcode, row.name, row.description, row.category_id, row.brand_id, row.supplier_id, row.cost_price_clp, row.sale_price_clp, row.minimum_stock, row.active, importId, importId, row.previous_version));
    statements.push(env.DB.prepare(
      "INSERT INTO price_history (product_id, changed_by, previous_cost_clp, new_cost_clp, previous_sale_clp, new_sale_clp, reason) SELECT rows.product_id, imports.created_by, rows.previous_cost_clp, rows.cost_price_clp, rows.previous_sale_clp, rows.sale_price_clp, 'Importación: ' || imports.source_reference FROM catalog_import_rows rows JOIN catalog_imports imports ON imports.id = rows.import_id JOIN products ON products.id = rows.product_id WHERE rows.import_id = ? AND rows.product_id = ? AND imports.status = 'applying' AND products.mutation_token = imports.id AND (rows.previous_cost_clp IS NULL OR rows.previous_cost_clp != rows.cost_price_clp OR rows.previous_sale_clp != rows.sale_price_clp)",
    ).bind(importId, row.product_id));
    statements.push(env.DB.prepare(
      "INSERT INTO stock_history (operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) SELECT 'import:' || imports.id || ':' || rows.product_id, rows.product_id, imports.created_by, 'catalog_import', rows.previous_stock, rows.current_stock, 'Fuente verificada: ' || imports.source_reference FROM catalog_import_rows rows JOIN catalog_imports imports ON imports.id = rows.import_id JOIN products ON products.id = rows.product_id WHERE rows.import_id = ? AND rows.product_id = ? AND imports.status = 'applying' AND products.mutation_token = imports.id",
    ).bind(importId, row.product_id));
  }
  statements.push(env.DB.prepare(
    "UPDATE catalog_imports SET status = 'applied', applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'applying'",
  ).bind(importId));
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const latest = await env.DB.prepare("SELECT status FROM catalog_imports WHERE id = ?").bind(importId).first();
    if (latest?.status === "applied") return json({ import_id: importId, status: "applied", idempotent: true });
    const message = String(error?.message ?? "");
    if (message.includes("stale_stock") || message.includes("incomplete_catalog_import") || message.includes("UNIQUE")) {
      return fail(409, "El catálogo o el stock cambió desde la vista previa. No se aplicó ningún cambio; genera una vista previa nueva.");
    }
    return fail(409, "No se pudo aplicar la importación; no se aplicó ningún cambio.");
  }
  return json({ import_id: importId, status: "applied", rows: rows.length, source_reference: catalogImport.source_reference });
}

async function previewStockImport(request, env, staff) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return fail(400, "No se pudo leer el formulario de importación.");
  }
  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function") return fail(400, "Selecciona un archivo Excel .xlsx.");
  if (file.size < 1 || file.size > MAX_STOCK_IMPORT_BYTES) return fail(413, "El Excel debe pesar como máximo 5 MB.");
  if (!String(file.name ?? "").toLowerCase().endsWith(".xlsx")) return fail(400, "Solo se admiten libros Excel .xlsx.");
  const sourceReference = String(form.get("source_reference") ?? "").trim();
  const mode = form.get("mode");
  if (form.get("stock_verified") !== "true") return fail(400, "Confirma que las cantidades de la planilla fueron revisadas.");
  if (!sourceReference || sourceReference.length > 160) return fail(400, "Indica una referencia de origen de hasta 160 caracteres.");
  if (!["replace", "add"].includes(mode)) return fail(400, "Elige si la planilla reemplaza el stock o suma unidades recibidas.");

  let inputRows;
  try {
    inputRows = parseStockWorkbook(await file.arrayBuffer());
  } catch (error) {
    return fail(400, error.message);
  }
  if (inputRows.length > MAX_STOCK_IMPORT_ROWS) return fail(400, `Cada Excel admite hasta ${MAX_STOCK_IMPORT_ROWS} productos.`);

  const [bySku, byBarcode] = await Promise.all([
    productsForCodes(env.DB, "sku", inputRows.map((row) => row.sku)),
    productsForCodes(env.DB, "barcode", inputRows.map((row) => row.barcode)),
  ]);
  const seenProducts = new Set();
  const stagedRows = [];
  let stockChanges = 0;
  for (const row of inputRows) {
    const skuProduct = row.sku ? bySku.get(row.sku) : null;
    const barcodeProduct = row.barcode ? byBarcode.get(row.barcode) : null;
    if (skuProduct && barcodeProduct && skuProduct.id !== barcodeProduct.id) {
      return fail(409, `Fila ${row.row_number}: el SKU y el código de barras pertenecen a productos distintos.`);
    }
    const product = skuProduct || barcodeProduct;
    if (!product) {
      return fail(404, `Fila ${row.row_number}: no se encontró el producto con SKU ${row.sku ?? "—"} o código ${row.barcode ?? "—"}.`);
    }
    if (seenProducts.has(product.id)) return fail(400, `Fila ${row.row_number}: el producto aparece más de una vez en la planilla.`);
    seenProducts.add(product.id);
    const newStock = mode === "add" ? product.stock + row.quantity : row.quantity;
    if (!Number.isSafeInteger(newStock) || newStock > MAX_STOCK) {
      return fail(400, `Fila ${row.row_number}: el stock resultante supera el máximo permitido.`);
    }
    if (newStock !== product.stock) stockChanges += 1;
    stagedRows.push({
      product_id: product.id,
      sku: product.sku,
      barcode: product.barcode,
      product_name: product.name,
      requested_quantity: row.quantity,
      previous_stock: product.stock,
      new_stock: newStock,
    });
  }

  const importId = crypto.randomUUID();
  const statements = [
    env.DB.prepare(
      "INSERT INTO stock_imports (id, created_by, source_reference, mode, status, expires_at) VALUES (?, ?, ?, ?, 'previewed', ?)",
    ).bind(importId, staff.id, sourceReference, mode, nowSeconds() + IMPORT_TTL_SECONDS),
    ...stagedRows.map((row) => env.DB.prepare(
      "INSERT INTO stock_import_rows (import_id, product_id, sku, barcode, product_name, requested_quantity, previous_stock, new_stock) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).bind(importId, row.product_id, row.sku, row.barcode, row.product_name, row.requested_quantity, row.previous_stock, row.new_stock)),
  ];
  try {
    await env.DB.batch(statements);
  } catch {
    return fail(409, "No se pudo guardar la vista previa del Excel. Revisa que no haya códigos repetidos y vuelve a intentarlo.");
  }
  return json({
    import_id: importId,
    expires_in_seconds: IMPORT_TTL_SECONDS,
    source_reference: sourceReference,
    mode,
    rows: stagedRows.length,
    stock_changes: stockChanges,
    preview_rows: stagedRows,
    requires_confirmation: `APLICAR ${importId}`,
  }, 201);
}

async function applyStockImport(request, env, staff, importId) {
  const body = await readJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "La confirmación no es válida.");
  if (body.confirmation !== `APLICAR ${importId}`) return fail(400, "La confirmación no coincide; no se modificó el stock.");
  const stockImport = await env.DB.prepare(
    "SELECT id, created_by, source_reference, mode, status, expires_at FROM stock_imports WHERE id = ? AND created_by = ?",
  ).bind(importId, staff.id).first();
  if (!stockImport) return fail(404, "Vista previa de stock no encontrada.");
  if (stockImport.status === "applied") return json({ import_id: importId, status: "applied", idempotent: true });
  if (stockImport.status !== "previewed" || stockImport.expires_at <= nowSeconds()) {
    return fail(409, "La vista previa expiró o ya no está disponible. Genera otra.");
  }
  const { results: rows } = await env.DB.prepare(
    "SELECT product_id, previous_stock, new_stock FROM stock_import_rows WHERE import_id = ? ORDER BY product_id",
  ).bind(importId).all();
  if (!rows?.length) return fail(409, "La vista previa está vacía.");
  const statements = [
    env.DB.prepare(
      "UPDATE stock_imports SET status = 'applying' WHERE id = ? AND created_by = ? AND status = 'previewed' AND expires_at > ?",
    ).bind(importId, staff.id, nowSeconds()),
    ...rows.map((row) => env.DB.prepare(
      "INSERT INTO stock_history (operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason, stock_import_id) SELECT 'stock-import:' || imports.id || ':' || rows.product_id, rows.product_id, imports.created_by, 'adjustment', rows.previous_stock, rows.new_stock, 'Importación Excel (' || imports.mode || '): ' || imports.source_reference, imports.id FROM stock_import_rows rows JOIN stock_imports imports ON imports.id = rows.import_id WHERE rows.import_id = ? AND rows.product_id = ? AND imports.status = 'applying'",
    ).bind(importId, row.product_id)),
    env.DB.prepare(
      "UPDATE stock_imports SET status = 'applied', applied_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND status = 'applying'",
    ).bind(importId),
  ];
  try {
    await env.DB.batch(statements);
  } catch (error) {
    const latest = await env.DB.prepare("SELECT status FROM stock_imports WHERE id = ?").bind(importId).first();
    if (latest?.status === "applied") return json({ import_id: importId, status: "applied", idempotent: true });
    const message = String(error?.message ?? "");
    if (message.includes("stale_stock_count") || message.includes("incomplete_stock_import")) {
      return fail(409, "El stock cambió desde la vista previa. No se aplicó ningún cambio; genera una vista previa nueva.");
    }
    return fail(409, "No se pudo aplicar la importación; no se modificó el stock.");
  }
  await recordAudit(env.DB, request, staff, "importacion_stock_excel", importId, {
    mode: stockImport.mode,
    source_reference: stockImport.source_reference,
    rows: rows.length,
  });
  return json({ import_id: importId, status: "applied", rows: rows.length, mode: stockImport.mode });
}

async function productHistory(db, productId, type) {
  const product = await db.prepare("SELECT id FROM products WHERE id = ?").bind(productId).first();
  if (!product) return fail(404, "Producto no encontrado.");
  const table = type === "stock"
    ? "SELECT history.id, history.change_type, history.previous_stock, history.new_stock, history.reason, history.created_at, staff.display_name AS changed_by FROM stock_history history JOIN staff ON staff.id = history.changed_by WHERE history.product_id = ? ORDER BY history.id DESC LIMIT 100"
    : "SELECT history.id, history.previous_cost_clp, history.new_cost_clp, history.previous_sale_clp, history.new_sale_clp, history.reason, history.created_at, staff.display_name AS changed_by FROM price_history history JOIN staff ON staff.id = history.changed_by WHERE history.product_id = ? ORDER BY history.id DESC LIMIT 100";
  const { results } = await db.prepare(table).bind(productId).all();
  return json({ results: results ?? [] });
}

function validateWriteoffBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw httpError(400, "El registro de merma no es válido.");
  }
  const requestKey = requiredText(body.request_id, "El identificador de solicitud", 100);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestKey)) {
    throw httpError(400, "El identificador de solicitud debe ser un UUID válido.");
  }
  const productId = requiredText(body.product_id, "El producto", 100);
  const quantity = integer(body.quantity, "La cantidad", { maximum: MAX_STOCK, minimum: 1 });
  const allowedReasons = new Set([
    "Dañado en tienda",
    "Defecto de editorial",
    "Extravío / Robo",
    "Uso interno",
    "Otro",
  ]);
  if (!allowedReasons.has(body.reason)) throw httpError(400, "Selecciona un motivo de merma válido.");
  const observation = requiredText(body.observation, "La observación", 1000);
  return { requestKey, productId, quantity, reason: body.reason, observation };
}

async function createInventoryWriteoff(request, env, staff) {
  let writeoff;
  try {
    writeoff = validateWriteoffBody(await readJson(request));
  } catch (error) {
    return fail(error.status || 400, error.message);
  }

  const prior = await env.DB.prepare(
    "SELECT request_key, product_id, actor_id, quantity, reason, observation, stock_history_id FROM inventory_writeoffs WHERE request_key = ?",
  ).bind(writeoff.requestKey).first();
  if (prior) {
    const sameRequest = prior.product_id === writeoff.productId
      && prior.actor_id === staff.id
      && prior.quantity === writeoff.quantity
      && prior.reason === writeoff.reason
      && prior.observation === writeoff.observation;
    return sameRequest
      ? json({ ...prior, idempotent: true })
      : fail(409, "El identificador de solicitud ya fue utilizado para otra merma.");
  }

  const historyOperationKey = `merma:${writeoff.requestKey}`;
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO stock_history (operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) SELECT ?, products.id, ?, 'adjustment', products.stock, products.stock - ?, 'Merma: ' || ? || ' — ' || ? FROM products WHERE products.id = ? AND products.active = 1 AND products.stock >= ?",
      ).bind(
        historyOperationKey,
        staff.id,
        writeoff.quantity,
        writeoff.reason,
        writeoff.observation,
        writeoff.productId,
        writeoff.quantity,
      ),
      env.DB.prepare(
        "INSERT INTO inventory_writeoffs (request_key, product_id, actor_id, stock_history_id, quantity, reason, observation) SELECT ?, history.product_id, ?, history.id, ?, ?, ? FROM stock_history history WHERE history.operation_key = ?",
      ).bind(
        writeoff.requestKey,
        staff.id,
        writeoff.quantity,
        writeoff.reason,
        writeoff.observation,
        historyOperationKey,
      ),
      env.DB.prepare(
        "INSERT INTO audit_events (event_type, actor_id, actor_username, actor_role, target_id, details_json, client_ip) SELECT 'merma_stock', staff.id, staff.username, staff.role, ?, json_object('producto_id', products.id, 'sku', products.sku, 'producto_nombre', products.name, 'cantidad_merma', ?, 'stock_anterior', history.previous_stock, 'stock_nuevo', history.new_stock, 'motivo', ?, 'observacion', ?), ? FROM inventory_writeoffs writeoffs JOIN products ON products.id = writeoffs.product_id JOIN staff ON staff.id = writeoffs.actor_id JOIN stock_history history ON history.id = writeoffs.stock_history_id WHERE writeoffs.request_key = ?",
      ).bind(
        writeoff.requestKey,
        writeoff.quantity,
        writeoff.reason,
        writeoff.observation,
        request.headers.get("cf-connecting-ip"),
        writeoff.requestKey,
      ),
    ]);
  } catch (error) {
    const existing = await env.DB.prepare(
      "SELECT request_key, product_id, actor_id, quantity, reason, observation, stock_history_id FROM inventory_writeoffs WHERE request_key = ?",
    ).bind(writeoff.requestKey).first();
    if (existing) {
      const sameRequest = existing.product_id === writeoff.productId
        && existing.actor_id === staff.id
        && existing.quantity === writeoff.quantity
        && existing.reason === writeoff.reason
        && existing.observation === writeoff.observation;
      return sameRequest
        ? json({ ...existing, idempotent: true })
        : fail(409, "El identificador de solicitud ya fue utilizado para otra merma.");
    }
    const message = String(error?.message ?? "");
    if (message.includes("UNIQUE constraint failed: inventory_writeoffs.request_key")) {
      return fail(409, "La merma se está procesando; actualiza el historial antes de reintentar.");
    }
    throw error;
  }

  const created = await env.DB.prepare(
    "SELECT writeoffs.request_key, writeoffs.product_id, writeoffs.actor_id, writeoffs.stock_history_id, writeoffs.quantity, writeoffs.reason, writeoffs.observation, history.previous_stock, history.new_stock, writeoffs.created_at FROM inventory_writeoffs writeoffs JOIN stock_history history ON history.id = writeoffs.stock_history_id WHERE writeoffs.request_key = ?",
  ).bind(writeoff.requestKey).first();
  if (created) return json(created, 201);

  const product = await env.DB.prepare("SELECT stock FROM products WHERE id = ? AND active = 1")
    .bind(writeoff.productId).first();
  if (!product) return fail(404, "El producto no existe o está inactivo.");
  return fail(409, `Stock insuficiente: hay ${product.stock} unidad(es) disponibles.`);
}

async function productRoute(request, env, staff, path, method) {
  if (path === "/api/products" && method === "GET") return listProducts(request, env, staff);
  if (path === "/api/products" && method === "POST") {
    if (staff.role !== "admin") return fail(403, "Solo administración puede gestionar productos.");
    return createProduct(request, env, staff);
  }
  const historyMatch = path.match(/^\/api\/products\/([^/]+)\/(stock-history|price-history)$/);
  if (historyMatch && method === "GET") {
    if (staff.role !== "admin") return fail(403, "Solo administración puede consultar el historial.");
    return productHistory(env.DB, decodeURIComponent(historyMatch[1]), historyMatch[2] === "stock-history" ? "stock" : "price");
  }
  const productMatch = path.match(/^\/api\/products\/([^/]+)$/);
  if (!productMatch) return null;
  const id = decodeURIComponent(productMatch[1]);
  if (method === "GET") {
    if (staff.role !== "admin") return fail(403, "Solo administración puede consultar la ficha completa.");
    const product = await loadProduct(env.DB, id);
    return product ? json(product) : fail(404, "Producto no encontrado.");
  }
  if (staff.role !== "admin") return fail(403, "Solo administración puede gestionar productos.");
  if (method === "PATCH" || method === "PUT") return updateProduct(request, env, staff, id);
  if (method === "DELETE") {
    const product = await env.DB.prepare("SELECT version FROM products WHERE id = ?").bind(id).first();
    if (!product) return fail(404, "Producto no encontrado.");
    const mutationToken = crypto.randomUUID();
    await env.DB.prepare("UPDATE products SET active = 0, version = version + 1, mutation_token = ? WHERE id = ? AND version = ?")
      .bind(mutationToken, id, product.version).run();
    const saved = await env.DB.prepare("SELECT mutation_token FROM products WHERE id = ?").bind(id).first();
    return saved?.mutation_token === mutationToken ? json({ id, active: 0 }) : fail(409, "El producto cambió; recarga e inténtalo nuevamente.");
  }
  return fail(405, "Método no permitido.");
}

export async function handleCatalogRoute(request, env, staff) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (path === "/api/inventory/write-offs" && method === "POST") {
    return createInventoryWriteoff(request, env, staff);
  }
  if (path.startsWith("/api/stock/import/") && staff.role !== "admin") {
    return fail(403, "Solo administración puede importar stock.");
  }
  if (path === "/api/stock/import/preview" && method === "POST") return previewStockImport(request, env, staff);
  const stockImportApplyMatch = path.match(/^\/api\/stock\/import\/([^/]+)\/apply$/);
  if (stockImportApplyMatch && method === "POST") {
    return applyStockImport(request, env, staff, decodeURIComponent(stockImportApplyMatch[1]));
  }
  if (path.startsWith("/api/catalog/") && staff.role !== "admin") {
    return fail(403, "Solo administración puede gestionar el catálogo.");
  }
  if (path === "/api/catalog/import/preview" && method === "POST") return previewCatalogImport(request, env, staff);
  const importApplyMatch = path.match(/^\/api\/catalog\/import\/([^/]+)\/apply$/);
  if (importApplyMatch && method === "POST") return applyCatalogImport(request, env, staff, decodeURIComponent(importApplyMatch[1]));
  const lookup = await lookupRoute(request, env, staff, path, method);
  if (lookup) return lookup;
  return productRoute(request, env, staff, path, method);
}

export const __catalogTest = {
  normalizeProductBody: validateProductBody,
  normalizeWriteoff: validateWriteoffBody,
  parseStockWorkbook,
};
