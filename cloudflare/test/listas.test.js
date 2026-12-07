import test from 'node:test';
import assert from 'node:assert/strict';
import { crearD1, sembrar } from './helpers/d1.js';
import {
  HttpError, asociarCodigo, boletaDe, buscarArticulos, buscarProductos, confirmarLista, crearLista, editarLista, generarTicket,
  guardarLista, listasGuardadas, pyRoundInt, reutilizarLista, serializarLista, validarMetadatos,
} from '../src/listas.js';

const LINEAS = ['3 cuadernos universitarios 100 hojas', '10 lápices grafito HB', '1 regla 30cm', '2 pegamento en barra', '1 mochila con ruedas'];
const nueva = () => { const d = crearD1(); sembrar(d.db); return d; };
const lista = async (env, vendedor = 1, meta = {}) => crearLista(env, vendedor, LINEAS, 'MANUAL', validarMetadatos(meta));
const rechaza = async (promesa, status, texto) => {
  await assert.rejects(promesa, (e) => { assert.ok(e instanceof HttpError, String(e)); assert.equal(e.status, status); if (texto) assert.match(e.message, texto); return true; });
};

test('las migraciones (incluida la 0004) se aplican y dejan las claves foráneas consistentes', () => {
  const { db } = nueva();
  const columnas = (tabla) => db.prepare(`PRAGMA table_info(${tabla})`).all().map((c) => c.name);
  for (const c of ['nombre', 'categoria', 'anio_escolar', 'colegio_id', 'curso_id', 'reutilizada_de']) assert.ok(columnas('listas').includes(c), c);
  for (const c of ['producto_id', 'producto_fijado']) assert.ok(columnas('detalle_lista').includes(c), c);
  assert.ok(columnas('ordenes').includes('referencia'));
  assert.deepEqual(columnas('codigo_asociado'), ['id', 'codigo', 'producto_id', 'creado_en']);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('metadatos: valida largo, año y que un curso tenga colegio', () => {
  assert.deepEqual(validarMetadatos({ nombre: ' A ', anio_escolar: '2026', colegio: 'X', curso: '1° B' }), { nombre: 'A', categoria: '', colegio: 'X', curso: '1° B', anio_escolar: 2026 });
  for (const malo of [{ curso: '1° A' }, { anio_escolar: 'abc' }, { anio_escolar: '1800' }, { nombre: 'x'.repeat(121) }, { categoria: 'x'.repeat(81) }]) {
    assert.throws(() => validarMetadatos(malo), (e) => e instanceof HttpError && e.status === 400, JSON.stringify(malo).slice(0, 40));
  }
});

test('el análisis clasifica las líneas y sugiere el producto más barato de cada artículo', async () => {
  const { env } = nueva();
  const id = await lista(env);
  const datos = await serializarLista(env, id);
  assert.deepEqual(datos.lineas.map((l) => l.estado), ['RECONOCIDO', 'RECONOCIDO', 'RECONOCIDO', 'DUDOSO', 'NO_ENCONTRADO']);
  assert.deepEqual(datos.lineas.map((l) => l.producto?.sku ?? null), ['CU-001', 'LG-001', 'RG-001', 'AD-001', null]);
  assert.equal(datos.total, 3 * 1900 + 10 * 100 + 1200 + 2 * 700);
  assert.equal(datos.neto, 7815);
  assert.equal(datos.iva, 9300 - 7815);
  assert.equal(datos.origen, 'MANUAL');
  assert.match(datos.nombre, /^Lista \d{2}-\d{2}-\d{4}$/);
});

test('un resultado vacío o de más de 100 líneas se rechaza con 422', async () => {
  const { env } = nueva();
  await rechaza(crearLista(env, 1, ['', '  ', '-'], 'MANUAL', validarMetadatos({})), 422, /No se reconocieron/);
  await rechaza(crearLista(env, 1, Array.from({ length: 101 }, () => 'lápiz'), 'MANUAL', validarMetadatos({})), 422);
});

test('colegio y curso se crean una sola vez y quedan en la lista', async () => {
  const { env, db } = nueva();
  const meta = { nombre: '1° Básico', colegio: 'Los Alerces', curso: '1° A', anio_escolar: 2026, categoria: 'Útiles' };
  const a = await serializarLista(env, await lista(env, 1, meta));
  await lista(env, 2, meta);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM colegio').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM curso').get().n, 1);
  assert.deepEqual([a.nombre, a.colegio, a.curso, a.anio_escolar, a.categoria], ['1° Básico', 'Los Alerces', '1° A', 2026, 'Útiles']);
});

test('buscar productos: todas las palabras, código de barras, código asociado y errores de escritura', async () => {
  const { env } = nueva();
  const azules = await buscarProductos(env, 'lápices azules');
  assert.deepEqual(azules.map((p) => p.sku), ['LP-3', 'LP-1']);          // por precio: 200, 350; sin el lápiz rojo ni el bolígrafo
  assert.deepEqual([azules[0].precio, azules[0].codigo_barras], [200, '7801234500035']);
  assert.deepEqual((await buscarProductos(env, '7801234500011')).map((p) => p.sku), ['LP-1']);
  assert.deepEqual((await buscarProductos(env, 'lapiz grafitoo azul')).slice(0, 1).map((p) => p.sku), ['LP-3']);
  assert.deepEqual(await buscarProductos(env, 'a'), []);
  assert.equal((await buscarProductos(env, 'muneca'))[0].nombre, 'MUÑECA PLASTICA');   // el catálogo viene con caracteres rotos
  assert.deepEqual((await buscarArticulos(env, 'lapis grafito'))[0].nombre, 'Lápiz grafito HB');
});

test('asociar un código de barras: se encuentra después, no toca el original y rechaza duplicados y datos inválidos', async () => {
  const { env, db } = nueva();
  assert.deepEqual(await buscarProductos(env, '7809999000011'), []);
  const r = await asociarCodigo(env, 8, '7809999000011');
  assert.equal(r.nuevo, true);
  assert.deepEqual((await buscarProductos(env, '7809999000011')).map((p) => p.sku), ['LP-2']);
  assert.equal(db.prepare('SELECT codigo_barras FROM producto WHERE id = 8').get().codigo_barras, '');
  assert.equal((await asociarCodigo(env, 8, '780 999 900 0011')).nuevo, false);                 // repetir no duplica
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM codigo_asociado').get().n, 1);
  await rechaza(asociarCodigo(env, 8, '7801234500011'), 409, /ya pertenece a «LAPIZ PASTA AZUL BIC»/);   // código original de otro producto
  await rechaza(asociarCodigo(env, 7, '7809999000011'), 409, /LAPIZ PASTA ROJO BIC/);                    // código asociado a otro
  await rechaza(asociarCodigo(env, 8, 'abc'), 400);
  await rechaza(asociarCodigo(env, 999, '7809999000099'), 404);
});

test('editar: cambiar producto fija la línea y sugiere un sinónimo; cantidades, omitir y agregar', async () => {
  const { env, db } = nueva();
  const id = await lista(env);
  const antes = await serializarLista(env, id);
  const [cuaderno, lapiz, regla, pegamento, mochila] = antes.lineas;
  await editarLista(env, id, {
    lineas: [{ id: cuaderno.id, producto_id: 2 }, { id: pegamento.id, producto_id: 6, confirmar: true }, { id: lapiz.id, cantidad: 12 }],
    omitidas: [mochila.id], agregados: [{ producto_id: 8, cantidad: 2 }],
  });
  const despues = await serializarLista(env, id);
  assert.equal(despues.estado, 'CONFIRMADA');
  const por = Object.fromEntries(despues.lineas.map((l) => [l.texto_original, l]));
  assert.deepEqual([por[cuaderno.texto_original].producto.sku, por[cuaderno.texto_original].fijado, por[cuaderno.texto_original].estado], ['CU-014', true, 'CORREGIDO']);
  assert.deepEqual([por[pegamento.texto_original].estado, por[pegamento.texto_original].fijado], ['CORREGIDO', true]);
  assert.equal(por[lapiz.texto_original].cantidad, 12);
  assert.equal(por[lapiz.texto_original].fijado, false);
  assert.equal(despues.lineas.length, 5);   // 5 - 1 omitida + 1 agregada
  assert.deepEqual([por['Agregado por el vendedor'].producto.sku, por['Agregado por el vendedor'].cantidad], ['LP-2', 2]);
  const sinonimos = db.prepare('SELECT texto, articulo_id, aprobado FROM sinonimos ORDER BY texto').all();
  assert.deepEqual(sinonimos.map((s) => s.aprobado), [0, 0]);   // quedan sugeridos, sin aprobar
  assert.equal(despues.total, 3 * 2600 + 12 * 100 + 1200 + 2 * 700 + 2 * 350);
});

test('editar: líneas o productos inexistentes y listas de otro vendedor no se tocan', async () => {
  const { env, db } = nueva();
  const id = await lista(env);
  await rechaza(editarLista(env, id, { lineas: [{ id: 99999, cantidad: 2 }] }), 400, /inexistente/);
  await rechaza(editarLista(env, id, { lineas: [{ id: 1, producto_id: 999 }] }), 400);
  await rechaza(editarLista(env, id, { agregados: [{ producto_id: 999 }] }), 400);
  await rechaza(editarLista(env, id, { lineas: 'x' }), 400);
  await rechaza(editarLista(env, id, { lineas: [{ id: 1, cantidad: 'mucho' }] }), 400);
  const otra = await lista(env, 2);
  const lineaAjena = db.prepare('SELECT id FROM detalle_lista WHERE lista_id = ? LIMIT 1').get(otra).id;
  await rechaza(editarLista(env, id, { lineas: [{ id: lineaAjena, cantidad: 9 }] }), 400);
  assert.equal(db.prepare('SELECT cantidad FROM detalle_lista WHERE id = ?').get(lineaAjena).cantidad, 3);
  const antes = db.prepare('SELECT COUNT(*) AS n FROM detalle_lista').get().n;
  await rechaza(editarLista(env, id, { lineas: [{ id: 1, cantidad: 7 }], agregados: [{ producto_id: 999 }] }), 400);
  assert.equal(db.prepare('SELECT cantidad FROM detalle_lista WHERE id = 1').get().cantidad, 3, 'todo o nada: no se aplicó ningún cambio');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM detalle_lista').get().n, antes);
});

test('confirmación heredada por artículo (/confirmar/)', async () => {
  const { env, db } = nueva();
  const id = await lista(env);
  const lineas = (await serializarLista(env, id)).lineas;
  await confirmarLista(env, id, { correcciones: { [lineas[4].id]: 3 }, omitidas: [lineas[0].id], cantidades: { [lineas[1].id]: 4 }, agregados: [{ articulo_id: 4, cantidad: 2 }] });
  const d = await serializarLista(env, id);
  assert.equal(d.lineas.length, 5);
  assert.equal(d.lineas.find((l) => l.id === lineas[4].id).estado, 'CORREGIDO');
  assert.equal(d.lineas.find((l) => l.id === lineas[1].id).cantidad, 4);
  assert.equal(db.prepare('SELECT aprobado FROM sinonimos').all().every((s) => s.aprobado === 0), true);
  await rechaza(confirmarLista(env, id, { correcciones: { 99999: 1 } }), 400);
  await rechaza(confirmarLista(env, id, { correcciones: [] }), 400);
});

test('ticket y boleta: número T-0001, mismo número al regenerar, referencia, totales con IVA', async () => {
  const { env, db } = nueva();
  const id = await lista(env);
  const { ordenId } = await generarTicket(env, 1, id, 'Familia Pérez');
  const b = await boletaDe(env, { ordenId });
  assert.deepEqual([b.numero_ticket, b.estado, b.referencia, b.total, b.neto, b.iva, b.vendedor, b.gama], ['T-0001', 'PENDIENTE', 'Familia Pérez', 9300, 7815, 1485, 'vendedor1', 'ECONOMICA']);
  assert.equal(b.lineas.length, 4);
  assert.deepEqual(b.lineas[0], { cantidad: 3, nombre: 'Cuaderno universitario económico', sku: 'CU-001', codigo_barras: '780100000001', precio_unitario: 1900, subtotal: 5700 });
  const lineas = (await serializarLista(env, id)).lineas;
  await editarLista(env, id, { lineas: [{ id: lineas[1].id, cantidad: 20 }] });
  const otra = await generarTicket(env, 1, id, 'Nuevo nombre');
  assert.equal(otra.ordenId, ordenId);
  const b2 = await boletaDe(env, { ordenId });
  assert.deepEqual([b2.numero_ticket, b2.referencia, b2.total], ['T-0001', 'Nuevo nombre', 9300 + 1000]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ordenes').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM detalle_orden WHERE orden_id = ?').get(ordenId).n, 4);
  assert.equal((await generarTicket(env, 2, await lista(env, 2))).ordenId > ordenId, true);
  assert.equal((await boletaDe(env, { ticket: 'T-0002' })).numero_ticket, 'T-0002');
  assert.equal(db.prepare('SELECT stock FROM producto WHERE id = 1').get().stock, 100, 'generar el ticket no descuenta stock');
});

test('ticket: lista ajena, vacía o ya cobrada; la boleta de otro vendedor no se ve', async () => {
  const { env, db } = nueva();
  const id = await lista(env);
  await rechaza(generarTicket(env, 2, id), 404);
  const sinProductos = await crearLista(env, 1, ['1 mochila con ruedas'], 'MANUAL', validarMetadatos({}));
  await rechaza(generarTicket(env, 1, sinProductos), 422, /no tiene productos/);
  const { ordenId } = await generarTicket(env, 1, id);
  db.prepare("UPDATE ordenes SET estado = 'PAGADA', pos_venta_id = '77' WHERE id = ?").run(ordenId);   // lo marca el POS por la API de integración
  await rechaza(generarTicket(env, 1, id), 422, /ya fue cobrada/);
  await rechaza(boletaDe(env, { ticket: 'T-0001', vendedorId: 2 }), 404);
  assert.equal((await boletaDe(env, { ticket: 'T-0001', vendedorId: 1 })).estado, 'PAGADA');
  await rechaza(boletaDe(env, { ticket: 'T-9999' }), 404);
});

test('listas guardadas: buscar por nombre, colegio, curso, año y artículo, con el conteo de líneas correcto', async () => {
  const { env } = nueva();
  const a = await lista(env, 1, { nombre: 'Útiles 1° básico', colegio: 'Los Alerces', curso: '1° A', anio_escolar: 2026 });
  const b = await crearLista(env, 2, ['2 cuadernos universitarios', '1 regla 30cm'], 'MANUAL', validarMetadatos({ nombre: 'Matemática', colegio: 'San Pedro', anio_escolar: 2025 }));
  const sinGuardar = await lista(env, 1, { nombre: 'No reutilizar' });
  await guardarLista(env, a, 1, validarMetadatos({ nombre: 'Útiles 1° básico', colegio: 'Los Alerces', curso: '1° A', anio_escolar: 2026 }));
  await guardarLista(env, b, 2, validarMetadatos({ nombre: 'Matemática', colegio: 'San Pedro', anio_escolar: 2025 }));
  const nombres = async (q) => (await listasGuardadas(env, q)).map((l) => l.nombre);
  assert.equal((await nombres('')).length, 2);
  assert.ok(!(await listasGuardadas(env, '')).some((item) => item.lista_id === sinGuardar));
  assert.deepEqual(await nombres('alerces'), ['Útiles 1° básico']);
  assert.deepEqual(await nombres('1° a'), ['Útiles 1° básico']);
  assert.deepEqual(await nombres('2025'), ['Matemática']);
  assert.deepEqual(await nombres('regla san pedro'), ['Matemática']);
  assert.equal((await nombres('cuadernos')).length, 2);
  assert.deepEqual(await nombres('%'), []);                                 // los comodines de LIKE no se interpretan
  const buscada = (await listasGuardadas(env, 'cuadernos')).find((l) => l.lista_id === a);
  assert.equal(buscada.lineas, 5, 'el conteo no depende del filtro');
  assert.deepEqual(Object.keys(buscada).sort(), ['anio_escolar', 'categoria', 'colegio', 'creada_en', 'curso', 'lineas', 'lista_id', 'nombre']);
});

test('reutilizar una lista guardada crea una copia independiente para otro vendedor', async () => {
  const { env, db } = nueva();
  const original = await lista(env, 1, { nombre: 'Base', colegio: 'Los Alerces', curso: '1° A', anio_escolar: 2026 });
  await guardarLista(env, original, 1, validarMetadatos({ nombre: 'Base', colegio: 'Los Alerces', curso: '1° A', anio_escolar: 2026 }));
  const linea = (await serializarLista(env, original)).lineas[0];
  await editarLista(env, original, { lineas: [{ id: linea.id, producto_id: 2 }] });
  const copiaId = await reutilizarLista(env, original, 2);
  const copia = await serializarLista(env, copiaId);
  assert.deepEqual([copia.origen, copia.estado, copia.nombre, copia.colegio, copia.curso], ['REUTILIZADA', 'EN_REVISION', 'Base', 'Los Alerces', '1° A']);
  assert.equal(copia.lineas.length, 5);
  assert.equal(copia.lineas[0].producto.sku, 'CU-014');
  assert.equal(copia.lineas[0].fijado, true);
  assert.equal(db.prepare('SELECT vendedor_id FROM listas WHERE id = ?').get(copiaId).vendedor_id, 2);
  await editarLista(env, copiaId, { omitidas: [copia.lineas[1].id] });
  assert.equal((await serializarLista(env, original)).lineas.length, 5, 'la original no cambia');
  assert.equal((await serializarLista(env, copiaId)).lineas.length, 4);
  await rechaza(reutilizarLista(env, 9999, 2), 404);
  assert.equal((await generarTicket(env, 2, copiaId)).ordenId > 0, true);
});

test('el redondeo del neto es el de Python (empate al par)', () => {
  assert.equal(pyRoundInt(7815.126), 7815);
  assert.equal(pyRoundInt(2.5), 2);
  assert.equal(pyRoundInt(3.5), 4);
  assert.equal(pyRoundInt(0.5), 0);
});
