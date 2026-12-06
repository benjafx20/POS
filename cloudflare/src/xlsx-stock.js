import { unzipSync } from "fflate";
import { XMLParser, XMLValidator } from "fast-xml-parser";

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_UNCOMPRESSED_BYTES = 12 * 1024 * 1024;
const MAX_ROWS = 950;
const decoder = new TextDecoder("utf-8", { fatal: true });
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  trimValues: false,
});

function asArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function text(value) {
  if (value == null) return "";
  if (typeof value !== "object") return String(value);
  return value["#text"] ?? "";
}

function richText(value) {
  if (value?.t != null) return text(value.t);
  return asArray(value?.r).map((run) => text(run?.t)).join("");
}

function safeXml(bytes, name) {
  let source;
  try {
    source = decoder.decode(bytes);
  } catch {
    throw new Error(`El archivo contiene XML ilegible (${name}).`);
  }
  if (/<!DOCTYPE|<!ENTITY/i.test(source) || XMLValidator.validate(source) !== true) {
    throw new Error(`El archivo contiene XML inválido o no permitido (${name}).`);
  }
  return parser.parse(source);
}

function resolveWorkbookTarget(target) {
  if (typeof target !== "string" || !target) throw new Error("El Excel no señala una hoja válida.");
  const parts = (target.startsWith("/") ? target.slice(1) : `xl/${target}`).split("/");
  const normalized = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!normalized.length) throw new Error("La ruta de la hoja Excel no es válida.");
      normalized.pop();
    } else {
      normalized.push(part);
    }
  }
  return normalized.join("/");
}

function columnIndex(address) {
  const match = /^([A-Z]+)\d+$/i.exec(address ?? "");
  if (!match) throw new Error("El Excel contiene una celda con referencia inválida.");
  let index = 0;
  for (const character of match[1].toUpperCase()) index = index * 26 + character.charCodeAt(0) - 64;
  return index - 1;
}

function normalizeHeader(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function cellValue(cell, sharedStrings) {
  if (!cell) return "";
  if (cell.f != null) throw new Error("El Excel no admite fórmulas en la hoja de stock; pega valores antes de cargarlo.");
  if (cell["@_t"] === "s") {
    const index = Number(text(cell.v));
    if (!Number.isInteger(index) || index < 0 || index >= sharedStrings.length) {
      throw new Error("El Excel contiene una referencia de texto inválida.");
    }
    return sharedStrings[index];
  }
  if (cell["@_t"] === "inlineStr") return richText(cell.is);
  return text(cell.v).trim();
}

function parseSharedStrings(xml) {
  if (!xml) return [];
  const parsed = safeXml(xml, "sharedStrings.xml");
  return asArray(parsed.sst?.si).map((item) => richText(item));
}

function sheetEntries(xml, sharedStrings) {
  const parsed = safeXml(xml, "hoja");
  const rows = asArray(parsed.worksheet?.sheetData?.row);
  if (!rows.length) throw new Error("La primera hoja del Excel está vacía.");
  return rows.map((row) => {
    const cells = new Map();
    for (const cell of asArray(row.c)) {
      const address = cell?.["@_r"];
      cells.set(columnIndex(address), cellValue(cell, sharedStrings));
    }
    return { rowNumber: Number(row["@_r"]) || 0, cells };
  });
}

function quantityValue(value, rowNumber) {
  const source = String(value ?? "").trim();
  if (!/^\d+$/.test(source)) {
    throw new Error(`Fila ${rowNumber}: la cantidad debe ser un entero no negativo.`);
  }
  const quantity = Number(source);
  if (!Number.isSafeInteger(quantity) || quantity > 2_147_483_647) {
    throw new Error(`Fila ${rowNumber}: la cantidad supera el máximo permitido.`);
  }
  return quantity;
}

export function parseStockWorkbook(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 4 || bytes.length > MAX_FILE_BYTES) {
    throw new Error("El Excel debe pesar entre 1 byte y 5 MB.");
  }
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error("El archivo no parece un Excel .xlsx válido.");
  }

  let archive;
  try {
    archive = unzipSync(bytes);
  } catch {
    throw new Error("No se pudo abrir el Excel. Comprueba que sea un .xlsx válido.");
  }
  const entries = Object.entries(archive);
  const uncompressedBytes = entries.reduce((sum, [, contents]) => sum + contents.length, 0);
  if (uncompressedBytes > MAX_UNCOMPRESSED_BYTES) {
    throw new Error("El contenido descomprimido del Excel supera el límite permitido.");
  }
  const workbookXml = archive["xl/workbook.xml"];
  const relationsXml = archive["xl/_rels/workbook.xml.rels"];
  if (!workbookXml || !relationsXml) throw new Error("El archivo no contiene una estructura Excel .xlsx válida.");

  const workbook = safeXml(workbookXml, "workbook.xml");
  const firstSheet = asArray(workbook.workbook?.sheets?.sheet)[0];
  const relationshipId = firstSheet?.["@_r:id"];
  if (!relationshipId) throw new Error("El Excel no tiene una primera hoja válida.");

  const relations = safeXml(relationsXml, "workbook.xml.rels");
  const relation = asArray(relations.Relationships?.Relationship)
    .find((item) => item?.["@_Id"] === relationshipId);
  if (!relation || relation["@_TargetMode"] === "External") {
    throw new Error("No se pudo localizar la primera hoja del Excel.");
  }
  const sheetPath = resolveWorkbookTarget(relation["@_Target"]);
  const sheetXml = archive[sheetPath];
  if (!sheetXml) throw new Error("No se encontró el contenido de la primera hoja del Excel.");

  const sharedStrings = parseSharedStrings(archive["xl/sharedStrings.xml"]);
  const rows = sheetEntries(sheetXml, sharedStrings);
  const headerRow = rows.find((row) => row.cells.size);
  if (!headerRow) throw new Error("La primera hoja del Excel no tiene encabezados.");

  const skuHeaders = new Set(["sku", "codigo_sku", "codigo"]);
  const barcodeHeaders = new Set(["barcode", "codigo_de_barras", "codigo_barras", "ean"]);
  const quantityHeaders = new Set(["stock", "stock_actual", "existencias", "cantidad", "cantidad_recibida", "unidades"]);
  const columns = { sku: [], barcode: [], quantity: [] };
  for (const [index, value] of headerRow.cells) {
    const header = normalizeHeader(value);
    if (skuHeaders.has(header)) columns.sku.push(index);
    if (barcodeHeaders.has(header)) columns.barcode.push(index);
    if (quantityHeaders.has(header)) columns.quantity.push(index);
  }
  if (columns.sku.length > 1 || columns.barcode.length > 1 || columns.quantity.length > 1) {
    throw new Error("La hoja tiene columnas duplicadas de SKU, código de barras o cantidad.");
  }
  if ((!columns.sku.length && !columns.barcode.length) || columns.quantity.length !== 1) {
    throw new Error("El Excel requiere una columna SKU o código de barras, y una columna de cantidad/stock.");
  }

  const seenSkus = new Set();
  const seenBarcodes = new Set();
  const dataRows = rows.filter((row) => row.rowNumber > headerRow.rowNumber && row.cells.size);
  if (!dataRows.length) throw new Error("La primera hoja debe incluir al menos un producto.");
  if (dataRows.length > MAX_ROWS) throw new Error(`Cada Excel admite hasta ${MAX_ROWS} productos.`);

  return dataRows.map((row) => {
    const sku = columns.sku.length ? String(row.cells.get(columns.sku[0]) ?? "").trim() : "";
    const barcode = columns.barcode.length ? String(row.cells.get(columns.barcode[0]) ?? "").trim() : "";
    if (!sku && !barcode) throw new Error(`Fila ${row.rowNumber}: falta el SKU o el código de barras.`);
    if (sku.length > 100 || barcode.length > 100) throw new Error(`Fila ${row.rowNumber}: un código supera 100 caracteres.`);
    if (sku && seenSkus.has(sku)) throw new Error(`Fila ${row.rowNumber}: SKU repetido dentro del Excel.`);
    if (barcode && seenBarcodes.has(barcode)) throw new Error(`Fila ${row.rowNumber}: código de barras repetido dentro del Excel.`);
    if (sku) seenSkus.add(sku);
    if (barcode) seenBarcodes.add(barcode);
    return {
      row_number: row.rowNumber,
      sku: sku || null,
      barcode: barcode || null,
      quantity: quantityValue(row.cells.get(columns.quantity[0]), row.rowNumber),
    };
  });
}
