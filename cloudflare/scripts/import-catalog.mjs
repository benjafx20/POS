import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEADER_ALIASES = {
  sku: ['sku', 'codigo_sku', 'codigo'],
  nombre: ['nombre', 'nombre_producto', 'producto'],
  articulo: ['articulo', 'nombre_articulo'],
  gama: ['gama', 'linea'],
  precio: ['precio', 'precio_unitario'],
  stock: ['stock', 'stock_actual', 'existencias', 'cantidad_stock'],
  marca: ['marca'],
  codigo_barras: ['codigo_barras', 'barcode', 'ean'],
  categoria: ['categoria'],
};
// La «gama» (Económica/Premium) ya no se clasifica: la columna es opcional y, si falta, se usa un valor interno fijo.
const REQUIRED = ['sku', 'nombre', 'articulo', 'precio', 'stock'];
const GAMA_POR_DEFECTO = 'General';

const normalizeHeader = (value) => String(value).normalize('NFD')
  .replace(/\p{Diacritic}/gu, '').trim().toLowerCase()
  .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const sqlString = (value) => `'${String(value).replaceAll("'", "''")}'`;
const isInteger = (value) => /^\d+$/.test(String(value));

function detectDelimiter(header) {
  let commas = 0, semicolons = 0, quoted = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === '"' && header[i + 1] === '"' && quoted) { i++; continue; }
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ',') commas++;
    else if (!quoted && ch === ';') semicolons++;
  }
  return semicolons > commas ? ';' : ',';
}

function parseRows(source, delimiter) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.length === 0) {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell); cell = '';
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell); cell = '';
      if (row.some((value) => value.trim() !== '')) rows.push(row);
      row = [];
      if (ch === '\r' && source[i + 1] === '\n') i++;
    } else {
      cell += ch;
    }
  }
  if (quoted) throw new Error('CSV inválido: comillas sin cerrar.');
  row.push(cell);
  if (row.some((value) => value.trim() !== '')) rows.push(row);
  return rows;
}

export function parseCatalogCsv(source) {
  const content = String(source).replace(/^\uFEFF/, '');
  const firstLine = content.split(/\r?\n/, 1)[0] || '';
  const rows = parseRows(content, detectDelimiter(firstLine));
  if (rows.length < 2) throw new Error('El CSV debe incluir encabezado y al menos un producto.');
  const header = rows[0].map(normalizeHeader);
  const columns = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    const positions = header.map((name, i) => aliases.includes(name) ? i : -1).filter((i) => i >= 0);
    if (positions.length > 1) throw new Error(`El CSV contiene más de una columna para "${field}".`);
    if (positions.length) columns[field] = positions[0];
  }
  const missing = REQUIRED.filter((field) => columns[field] === undefined);
  if (missing.length) throw new Error(`Faltan columnas obligatorias: ${missing.join(', ')}. Stock debe venir explícito en cada fila.`);

  const products = [];
  const skus = new Set();
  for (let index = 1; index < rows.length; index++) {
    const row = rows[index];
    if (row.length !== header.length) throw new Error(`Fila CSV ${index + 1}: cantidad de columnas incorrecta.`);
    const record = Object.fromEntries(Object.keys(HEADER_ALIASES).map((field) => [
      field, columns[field] === undefined ? '' : row[columns[field]].trim(),
    ]));
    for (const field of REQUIRED) {
      if (!record[field]) throw new Error(`Fila CSV ${index + 1}: "${field}" es obligatorio.`);
    }
    if (!record.gama) record.gama = GAMA_POR_DEFECTO;
    for (const field of ['precio', 'stock']) {
      if (!isInteger(record[field])) throw new Error(`Fila CSV ${index + 1}: "${field}" debe ser un entero no negativo explícito.`);
      record[field] = Number(record[field]);
      if (!Number.isSafeInteger(record[field])) throw new Error(`Fila CSV ${index + 1}: "${field}" excede el rango seguro.`);
    }
    const skuKey = record.sku.toLocaleLowerCase();
    if (skus.has(skuKey)) throw new Error(`Fila CSV ${index + 1}: SKU duplicado "${record.sku}".`);
    skus.add(skuKey);
    products.push(record);
  }
  if (!products.length) throw new Error('El CSV no contiene productos.');
  return products;
}

export function buildCatalogSql(products) {
  if (!Array.isArray(products) || !products.length) throw new Error('No hay productos para importar.');
  const gamas = [...new Set(products.map((p) => p.gama))];
  const articulos = [...new Set(products.map((p) => p.articulo))];
  const lines = [
    '-- Importación generada desde CSV; inserta productos sin sobrescribir SKU existentes.',
    ...gamas.map((name) => `INSERT INTO gama(nombre) VALUES (${sqlString(name)}) ON CONFLICT(nombre) DO NOTHING;`),
    ...articulos.map((name) => `INSERT INTO articulo(nombre) VALUES (${sqlString(name)}) ON CONFLICT(nombre) DO NOTHING;`),
    `INSERT INTO producto(sku, nombre, articulo_id, gama_id, precio, stock, marca, codigo_barras, categoria)\nSELECT json_extract(j.value, '$.sku'), json_extract(j.value, '$.nombre'), a.id, g.id,\n       json_extract(j.value, '$.precio'), json_extract(j.value, '$.stock'),\n       json_extract(j.value, '$.marca'), json_extract(j.value, '$.codigo_barras'),\n       json_extract(j.value, '$.categoria')\nFROM json_each(${sqlString(JSON.stringify(products))}) AS j\nJOIN articulo a ON a.nombre = json_extract(j.value, '$.articulo')\nJOIN gama g ON g.nombre = json_extract(j.value, '$.gama');`,
  ];
  return `${lines.join('\n\n')}\n`;
}

function parseArgs(argv) {
  const args = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (!value.startsWith('--')) { args.positional.push(value); continue; }
    const key = value.slice(2);
    if (key === 'confirm-stock') { args.confirmStock = true; continue; }
    if (key === 'apply' || key === 'remote' || key === 'local') { args[key] = true; continue; }
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`Falta valor para --${key}.`);
    args[key] = argv[++i];
  }
  return args;
}

async function main(argv) {
  const args = parseArgs(argv);
  const [csvPath] = args.positional;
  if (!csvPath || !args.output || !args['stock-source'] || !args.confirmStock) {
    throw new Error('Uso: node scripts/import-catalog.mjs <catalogo.csv> --output generated/catalogo.sql --stock-source "<origen verificado>" --confirm-stock [--apply --database <nombre> --remote|--local]');
  }
  if (Boolean(args.remote) === Boolean(args.local)) throw new Error('Elige exactamente uno: --remote o --local.');
  if (args.apply && !args.database) throw new Error('--apply requiere --database.');
  const products = parseCatalogCsv(await (await import('node:fs/promises')).readFile(csvPath, 'utf8'));
  const output = path.resolve(ROOT, args.output);
  const relative = path.relative(ROOT, output);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !output.endsWith('.sql')) {
    throw new Error('--output debe ser un archivo .sql nuevo dentro de cloudflare/.');
  }
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, buildCatalogSql(products), { flag: 'wx' });
  console.log(`Generado ${path.relative(ROOT, output)}: ${products.length} productos; stock tomado explícitamente del CSV.`);
  console.log(`Origen de stock declarado: ${args['stock-source']}`);
  console.log('Revisa el SQL y el CSV antes de aplicarlo. No se actualizan SKU existentes.');
  if (args.apply) {
    const target = args.remote ? '--remote' : '--local';
    const result = spawnSync('npx', ['--no-install', 'wrangler', 'd1', 'execute', args.database, target, `--file=${output}`], { stdio: 'inherit' });
    if (result.error) throw new Error(`No se pudo ejecutar Wrangler: ${result.error.message}`);
    if (result.status !== 0) throw new Error(`Wrangler terminó con código ${result.status}; el SQL generado se conservó para inspección.`);
  } else {
    console.log(`Aplicar después de revisar: npx wrangler d1 execute <D1_NAME> ${args.remote ? '--remote' : '--local'} --file ${path.relative(ROOT, output)}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
