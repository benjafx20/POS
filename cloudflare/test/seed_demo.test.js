import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { crearD1 } from './helpers/d1.js';
import { crearLista, serializarLista, buscarProductos, validarMetadatos, generarTicket, boletaDe } from '../src/listas.js';

const SEED = new URL('../seed/demo_catalogo_stock_simulado.sql', import.meta.url);
const CSV_POS = new URL('../../../pos/cloudflare/seed/csv/', import.meta.url);
const LINEAS = ['3 Cuadernos college 7 mm 100 hojas', '10 Lápices grafito 2HB', '1 Goma de borrar', '1 Regla 30 cm', '2 Adhesivo en barra 36 g', '1 Tijera escolar punta roma', '1 Sacapuntas con depósito', '1 Mochila con ruedas'];

function base() {
  const d = crearD1();
  d.db.exec("INSERT INTO users(id, username, password_hash, role) VALUES (1,'vendedor1','x','Vendedor')");
  d.db.exec(fs.readFileSync(SEED, 'utf8'));
  return d;
}

test('los datos de prueba del analizador se aplican sobre su esquema (948 productos con stock simulado)', () => {
  const { db } = base();
  const n = (sql) => db.prepare(sql).get().n;
  assert.match(fs.readFileSync(SEED, 'utf8'), /^-- DATOS DE PRUEBA.*STOCK SIMULADO/);
  assert.equal(n('SELECT COUNT(*) AS n FROM producto'), 948);
  // La gama ya no se elige en ningún lado (interna/invisible): basta con que exista al menos una fila (la migración 0004 garantiza una; el seed de demostración puede agregar más, sin efecto en el comportamiento).
  assert.ok(n('SELECT COUNT(*) AS n FROM gama') >= 1);
  assert.ok(n('SELECT COUNT(*) AS n FROM articulo') > 300);
  assert.equal(n('SELECT COUNT(*) AS n FROM producto WHERE articulo_id IS NULL OR gama_id IS NULL'), 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(n('SELECT COUNT(*) AS n FROM producto WHERE stock = 0') > 10, true);
  assert.equal(n('SELECT COUNT(*) AS n FROM sinonimos'), 0, 'no se inventan sinónimos');
});

test('el stock del analizador coincide con el del POS (mismos datos de prueba)', (t) => {
  if (!fs.existsSync(CSV_POS)) return t.skip('no está la carpeta del POS');
  const { db } = base();
  const stock = new Map(db.prepare('SELECT sku, stock, precio FROM producto').all().map((p) => [p.sku, `${p.stock}|${p.precio}`]));
  let revisados = 0;
  for (const archivo of fs.readdirSync(CSV_POS).filter((f) => f.endsWith('.csv'))) {
    const [cabecera, ...filas] = fs.readFileSync(new URL(archivo, CSV_POS), 'utf8').trim().split('\n');
    const columnas = cabecera.split(',');
    for (const linea of filas.slice(0, 5)) {
      const celdas = linea.split(',');
      const sku = celdas[columnas.indexOf('sku')];
      assert.equal(stock.get(sku), `${celdas.at(-3)}|${celdas.at(-4)}`, sku);
      revisados += 1;
    }
  }
  assert.ok(revisados >= 50);
});

test('con el catálogo real: se analiza una lista, se busca por texto y por código y se genera el ticket', async () => {
  const { env, db } = base();
  const id = await crearLista(env, 1, LINEAS, 'MANUAL', validarMetadatos({ nombre: 'Prueba con catálogo real' }));
  const lista = await serializarLista(env, id);
  const con = lista.lineas.filter((l) => l.producto);
  assert.ok(con.length >= 6, `líneas con producto: ${con.length}/${lista.lineas.length}`);
  // La mochila no existe en el catálogo: igual que en el Django, queda como DUDOSO («Mostacilla unidad», 0,59) y exige revisión humana; nunca RECONOCIDO.
  assert.notEqual(lista.lineas.at(-1).estado, 'RECONOCIDO');
  assert.ok(lista.total > 0);
  assert.ok(con.every((l) => l.producto.precio >= 0 && l.producto.nombre && !/[\u0080-\u009f]/.test(l.producto.nombre)), 'los nombres se muestran sin caracteres rotos');
  const azules = await buscarProductos(env, 'lapiz azul');
  assert.ok(azules.length >= 1 && azules.every((p) => /azul/i.test(p.nombre) && /l[aá]piz|lapic/i.test(p.nombre)), JSON.stringify(azules.map((p) => p.nombre)));
  const conCodigo = db.prepare("SELECT sku, codigo_barras FROM producto WHERE codigo_barras <> '' LIMIT 1").get();
  assert.equal((await buscarProductos(env, conCodigo.codigo_barras))[0].sku, conCodigo.sku);
  const { ordenId } = await generarTicket(env, 1, id, 'Prueba');
  const boleta = await boletaDe(env, { ordenId });
  assert.equal(boleta.numero_ticket, 'T-0001');
  assert.equal(boleta.total, lista.total);
  assert.equal(boleta.lineas.length, con.length);
});
