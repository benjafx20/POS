// Lógica de listas, productos, boleta y tickets del analizador (port del Django vigente: listas/*.py y ordenes/servicios.py).
// Todas las funciones reciben env (con env.DB de D1) y lanzan HttpError con el estado HTTP que corresponde.
import { analizarLinea, emparejar, normalizar, reparar, similitud } from './texto.js';
import { consultarStockPos, StockPosError } from './stock.js';
import { CATEGORIA_LISTAS_ESCOLARES, LISTAS_ESCOLARES } from './listas_semilla.js';

export class HttpError extends Error {
  constructor(status, detalle, extra = {}) { super(Array.isArray(detalle) ? detalle.join(' ') : String(detalle)); this.status = status; this.detalle = detalle; this.extra = extra; }
}
const MAX_LINEAS_LISTA = 100;
const MAX_CAMBIOS = 200;
const nowIso = () => new Date().toISOString();

/** round() de Python para enteros: sobre el valor exacto del double y con empate al par. */
export function pyRoundInt(x) {
  const [entero, fraccion = '0'] = Math.abs(x).toFixed(40).split('.');
  let n = Number(entero);
  const primero = Number(fraccion[0]);
  const resto = /^0*$/.test(fraccion.slice(1));
  if (primero > 5 || (primero === 5 && !resto) || (primero === 5 && resto && n % 2 === 1)) n += 1;
  return x < 0 ? -n : n;
}
const totales = (total) => { const neto = pyRoundInt(total / 1.19); return { neto, iva: total - neto }; };
const positivoOError = (valor, mensaje = 'Datos inválidos') => {
  const n = Number(valor);
  if (!Number.isSafeInteger(n) || n < 1) throw new HttpError(400, mensaje);
  return n;
};
export async function sincronizarStockPos(env, productos) {
  try {
    return await consultarStockPos(env, productos);
  } catch (error) {
    if (error instanceof StockPosError) throw new HttpError(503, error.message);
    throw error;
  }
}

// ---------------------------------------------------------------- metadatos de la lista
export function validarMetadatos(datos = {}) {
  const texto = (valor) => String(valor ?? '').trim();
  const nombre = texto(datos.nombre), categoria = texto(datos.categoria), colegio = texto(datos.colegio), curso = texto(datos.curso);
  let anio = texto(datos.anio_escolar);
  if (nombre.length > 120 || categoria.length > 80 || colegio.length > 120 || curso.length > 50) throw new HttpError(400, 'Revisa el largo de los datos de la lista.');
  if (curso && !colegio) throw new HttpError(400, 'Indica el colegio para guardar un curso.');
  if (anio) {
    if (!/^[+-]?\d+$/.test(anio)) throw new HttpError(400, 'El año escolar debe ser un número.');
    anio = Number(anio);
    if (anio < 1900 || anio > 2200) throw new HttpError(400, 'El año escolar no es válido.');
  } else anio = null;
  return { nombre, categoria, colegio, curso, anio_escolar: anio };
}

function nombrePorDefecto() {
  const partes = new Intl.DateTimeFormat('es-CL', { timeZone: 'America/Santiago', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(new Date());
  const valor = (tipo) => partes.find((p) => p.type === tipo).value;
  return `Lista ${valor('day')}-${valor('month')}-${valor('year')}`;
}

async function obtenerOCrear(env, tabla, columnas, valores) {
  const donde = columnas.map((c) => `${c} = ?`).join(' AND ');
  await env.DB.prepare(`INSERT OR IGNORE INTO ${tabla}(${columnas.join(', ')}) VALUES(${columnas.map(() => '?').join(', ')})`).bind(...valores).run();
  return (await env.DB.prepare(`SELECT id FROM ${tabla} WHERE ${donde}`).bind(...valores).first()).id;
}

// ---------------------------------------------------------------- creación de listas
export async function crearLista(env, vendedorId, textos, origen, metadatos = validarMetadatos({})) {
  const articulos = ((await env.DB.prepare('SELECT id, nombre FROM articulo ORDER BY id').all()).results ?? []).map((r) => [r.id, r.nombre]);
  const sinonimos = new Map(((await env.DB.prepare('SELECT texto, articulo_id FROM sinonimos WHERE aprobado = 1').all()).results ?? []).map((r) => [r.texto, r.articulo_id]));
  const sugerido = new Map();   // el producto más barato de cada artículo
  for (const r of (await env.DB.prepare('SELECT articulo_id, id FROM producto ORDER BY articulo_id, precio, id').all()).results ?? []) if (!sugerido.has(r.articulo_id)) sugerido.set(r.articulo_id, r.id);
  const lineas = [];
  for (const texto of textos) {
    const analizada = analizarLinea(texto);
    if (!analizada) continue;
    const [cantidad, descripcion] = analizada;
    const [articuloId, estado, confianza] = emparejar(descripcion, articulos, sinonimos);
    lineas.push({ texto: String(texto).trim().slice(0, 200), cantidad, articuloId, productoId: articuloId ? sugerido.get(articuloId) ?? null : null, estado, confianza });
  }
  if (!lineas.length) throw new HttpError(422, 'No se reconocieron líneas en la lista.');
  if (lineas.length > MAX_LINEAS_LISTA) throw new HttpError(422, 'Datos inválidos');
  let colegioId = null, cursoId = null;
  if (metadatos.colegio) {
    colegioId = await obtenerOCrear(env, 'colegio', ['nombre'], [metadatos.colegio]);
    if (metadatos.curso) cursoId = await obtenerOCrear(env, 'curso', ['colegio_id', 'nombre'], [colegioId, metadatos.curso]);
  }
  const lista = await env.DB.prepare(`
    INSERT INTO listas(vendedor_id, origen, estado, creada_en, nombre, categoria, anio_escolar, colegio_id, curso_id, guardada)
    VALUES(?, ?, 'EN_REVISION', ?, ?, ?, ?, ?, ?, 0) RETURNING id
  `).bind(vendedorId, origen, nowIso(), metadatos.nombre || nombrePorDefecto(), metadatos.categoria, metadatos.anio_escolar, colegioId, cursoId).first();
  await env.DB.batch(lineas.map((l) => env.DB.prepare(`
    INSERT INTO detalle_lista(lista_id, texto_original, cantidad, articulo_id, producto_id, estado, confianza) VALUES(?, ?, ?, ?, ?, ?, ?)
  `).bind(lista.id, l.texto, l.cantidad, l.articuloId, l.productoId, l.estado, l.confianza)));
  return lista.id;
}

// ---------------------------------------------------------------- consulta y serialización
export async function listaDelVendedor(env, listaId, vendedorId) {
  return env.DB.prepare('SELECT id FROM listas WHERE id = ? AND vendedor_id = ?').bind(listaId, vendedorId).first();
}

export async function serializarLista(env, listaId) {
  const lista = await env.DB.prepare(`
    SELECT l.id, l.origen, l.estado, l.nombre, l.categoria, l.anio_escolar, l.creada_en, l.reutilizada_de, l.guardada,
           COALESCE(c.nombre, cc.nombre, '') AS colegio, COALESCE(cu.nombre, '') AS curso
    FROM listas l LEFT JOIN colegio c ON c.id = l.colegio_id LEFT JOIN curso cu ON cu.id = l.curso_id LEFT JOIN colegio cc ON cc.id = cu.colegio_id
    WHERE l.id = ?
  `).bind(listaId).first();
  if (!lista) throw new HttpError(404, 'Lista no encontrada');
  const filas = (await env.DB.prepare(`
    SELECT d.id, d.texto_original, d.cantidad, d.articulo_id, a.nombre AS articulo, d.estado, d.confianza, d.producto_fijado,
           p.id AS p_id, p.sku, p.nombre AS p_nombre, p.precio, p.codigo_barras, p.stock, g.nombre AS gama
    FROM detalle_lista d LEFT JOIN articulo a ON a.id = d.articulo_id LEFT JOIN producto p ON p.id = d.producto_id LEFT JOIN gama g ON g.id = p.gama_id
    WHERE d.lista_id = ? ORDER BY d.id
  `).bind(listaId).all()).results ?? [];
  let total = 0;
  let lineas = filas.map((d) => {
    const subtotal = d.p_id ? d.precio * d.cantidad : 0;
    total += subtotal;
    return {
      id: d.id, texto_original: d.texto_original, cantidad: d.cantidad, articulo: d.articulo ?? null, articulo_id: d.articulo_id, estado: d.estado,
      confianza: d.confianza, fijado: Boolean(d.producto_fijado),
      producto: d.p_id ? { id: d.p_id, sku: d.sku, nombre: reparar(d.p_nombre), precio: d.precio, codigo_barras: d.codigo_barras, stock: d.stock, gama: d.gama } : null,
      subtotal,
    };
  });
  const productos = lineas.filter((linea) => linea.producto).map((linea) => linea.producto);
  const productosActualizados = await sincronizarStockPos(env, productos);
  let productoIndex = 0;
  lineas = lineas.map((linea) => linea.producto
    ? { ...linea, producto: productosActualizados[productoIndex++] }
    : linea);
  return {
    lista_id: lista.id, origen: lista.reutilizada_de ? 'REUTILIZADA' : lista.origen, estado: lista.estado, gama: 'ECONOMICA', guardada: Boolean(lista.guardada),
    nombre: lista.nombre, categoria: lista.categoria, anio_escolar: lista.anio_escolar, colegio: lista.colegio, curso: lista.curso,
    creada_en: lista.creada_en, lineas, total, ...totales(total),
  };
}

// ---------------------------------------------------------------- búsqueda de productos y artículos
function productoDict(p, asociados) {
  return { id: p.id, sku: p.sku, nombre: reparar(p.nombre), precio: p.precio, codigo_barras: p.codigo_barras || asociados.get(p.id) || '', stock: p.stock, gama: p.gama, articulo_id: p.articulo_id };
}
const PRODUCTO_SQL = 'SELECT p.id, p.sku, p.nombre, p.precio, p.codigo_barras, p.stock, p.articulo_id, g.nombre AS gama FROM producto p JOIN gama g ON g.id = p.gama_id';
async function codigosAsociados(env) {
  const mapa = new Map();   // el primer código asociado (por id) de cada producto
  for (const r of (await env.DB.prepare('SELECT producto_id, codigo FROM codigo_asociado ORDER BY id').all()).results ?? []) if (!mapa.has(r.producto_id)) mapa.set(r.producto_id, r.codigo);
  return mapa;
}

/** Texto (todas las palabras deben aparecer; «lápiz azul» trae los lápices azules) o código de barras; si no hay coincidencia sugiere los más parecidos. */
export async function buscarProductos(env, q, limite = 30) {
  q = String(q ?? '').trim();
  if (q.length < 2) return [];
  const asociados = await codigosAsociados(env);
  const sinEspacios = q.replace(/ /g, '');
  if (/^\d+$/.test(sinEspacios) && sinEspacios.length >= 6) {
    const filas = (await env.DB.prepare(`${PRODUCTO_SQL}
      WHERE instr(p.codigo_barras, ?) > 0 OR p.id IN (SELECT producto_id FROM codigo_asociado WHERE codigo = ?) ORDER BY p.precio, p.id LIMIT ?`).bind(sinEspacios, sinEspacios, limite).all()).results ?? [];
    return sincronizarStockPos(env, filas.map((p) => productoDict(p, asociados)));
  }
  const productos = (await env.DB.prepare(`${PRODUCTO_SQL} ORDER BY p.id`).all()).results ?? [];
  const palabras = normalizar(reparar(q)).split(' ').filter(Boolean);
  const coinciden = [];
  for (const p of productos) {
    const toks = normalizar(reparar(p.nombre)).split(' ').filter(Boolean);
    if (palabras.length && palabras.every((w) => toks.some((t) => t.includes(w)))) coinciden.push([-palabras.filter((w) => toks.includes(w)).length, p.precio, p]);
  }
  if (coinciden.length) return sincronizarStockPos(env, coinciden.sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, limite).map(([, , p]) => productoDict(p, asociados)));
  return sincronizarStockPos(env, productos.map((p) => [similitud(q, reparar(p.nombre)), p]).sort((a, b) => b[0] - a[0]).slice(0, limite).filter(([s]) => s >= 0.45).map(([, p]) => productoDict(p, asociados)));
}

export async function buscarArticulos(env, q, limite = 5, minimo = 0.4) {
  q = String(q ?? '').trim();
  if (q.length < 2) return [];
  const articulos = (await env.DB.prepare('SELECT id, nombre FROM articulo ORDER BY id').all()).results ?? [];
  return articulos.map((a) => [similitud(q, a.nombre), a]).sort((x, y) => y[0] - x[0]).slice(0, limite).filter(([s]) => s >= minimo)
    .map(([s, a]) => ({ id: a.id, nombre: a.nombre, puntaje: Math.round(s * 100) / 100 }));
}

/** Asocia un código de barras desconocido a un producto (se guarda aparte: no cambia el código original del catálogo). */
export async function asociarCodigo(env, productoId, codigoCrudo) {
  const codigo = String(codigoCrudo ?? '').replace(/\s/g, '');
  if (!/^\d{6,20}$/.test(codigo)) throw new HttpError(400, 'El código de barras debe tener entre 6 y 20 dígitos.');
  const producto = await env.DB.prepare(`${PRODUCTO_SQL} WHERE p.id = ?`).bind(productoId).first();
  if (!producto) throw new HttpError(404, 'Producto no encontrado');
  let otro = await env.DB.prepare('SELECT nombre FROM producto WHERE codigo_barras = ? AND id <> ? LIMIT 1').bind(codigo, productoId).first();
  if (!otro) otro = await env.DB.prepare('SELECT p.nombre FROM codigo_asociado c JOIN producto p ON p.id = c.producto_id WHERE c.codigo = ? AND c.producto_id <> ? LIMIT 1').bind(codigo, productoId).first();
  if (otro) throw new HttpError(409, `Ese código ya pertenece a «${reparar(otro.nombre)}».`);
  let nuevo = false;
  if (producto.codigo_barras !== codigo) {
    const r = await env.DB.prepare('INSERT OR IGNORE INTO codigo_asociado(codigo, producto_id, creado_en) VALUES(?, ?, ?)').bind(codigo, productoId, nowIso()).run();
    nuevo = Boolean(r.meta?.changes);
  }
  const [productoActualizado] = await sincronizarStockPos(env, [productoDict(producto, await codigosAsociados(env))]);
  return { producto: productoActualizado, nuevo, sku: producto.sku, codigo };
}

// ---------------------------------------------------------------- edición después del análisis
export async function editarLista(env, listaId, { lineas = [], omitidas = [], agregados = [] } = {}) {
  if (![lineas, omitidas, agregados].every(Array.isArray) || lineas.length > MAX_CAMBIOS || omitidas.length > MAX_CAMBIOS || agregados.length > MAX_CAMBIOS) throw new HttpError(400, 'Datos inválidos');
  const sentencias = [];
  const omitirIds = omitidas.map((i) => positivoOError(i));
  const estados = new Map();
  for (const id of omitirIds) sentencias.push(env.DB.prepare('DELETE FROM detalle_lista WHERE lista_id = ? AND id = ?').bind(listaId, id));
  const omitidasSet = new Set(omitirIds);
  for (const cambio of lineas) {
    const id = positivoOError(cambio?.id);
    let detalle = estados.get(id) ?? await env.DB.prepare('SELECT id, texto_original, producto_id, articulo_id, producto_fijado, estado, confianza, cantidad FROM detalle_lista WHERE id = ? AND lista_id = ?').bind(id, listaId).first();
    if (!detalle) { if (omitidasSet.has(id)) continue; throw new HttpError(400, 'Línea o producto inexistente'); }
    detalle = { ...detalle };
    const elegido = cambio.producto_id ? await env.DB.prepare('SELECT id, articulo_id FROM producto WHERE id = ?').bind(positivoOError(cambio.producto_id)).first() : null;
    if (cambio.producto_id && !elegido) throw new HttpError(400, 'Línea o producto inexistente');
    const cambioProducto = elegido && elegido.id !== detalle.producto_id;
    if (cambioProducto) { detalle.producto_id = elegido.id; detalle.articulo_id = elegido.articulo_id; }
    if (cambioProducto || cambio.confirmar) {
      detalle.producto_fijado = 1; detalle.estado = 'CORREGIDO'; detalle.confianza = 1;
      const analizada = analizarLinea(detalle.texto_original);
      if (analizada && detalle.articulo_id && detalle.texto_original !== 'Agregado por el vendedor') {
        sentencias.push(env.DB.prepare('INSERT OR IGNORE INTO sinonimos(texto, articulo_id, aprobado) VALUES(?, ?, 0)').bind(normalizar(analizada[1]).slice(0, 120), detalle.articulo_id));
      }
    }
    if (cambio.cantidad) {
      const n = Number(cambio.cantidad);
      if (!Number.isFinite(n)) throw new HttpError(400, 'Datos inválidos');
      detalle.cantidad = Math.max(1, Math.trunc(n));
    }
    estados.set(id, detalle);
  }
  for (const [id, d] of estados) {
    if (omitidasSet.has(id)) continue;
    sentencias.push(env.DB.prepare('UPDATE detalle_lista SET producto_id = ?, articulo_id = ?, producto_fijado = ?, estado = ?, confianza = ?, cantidad = ? WHERE id = ? AND lista_id = ?')
      .bind(d.producto_id, d.articulo_id, d.producto_fijado, d.estado, d.confianza, d.cantidad, id, listaId));
  }
  for (const extra of agregados) {
    const producto = await env.DB.prepare('SELECT id, articulo_id FROM producto WHERE id = ?').bind(positivoOError(extra?.producto_id)).first();
    if (!producto) throw new HttpError(400, 'Línea o producto inexistente');
    const n = Number(extra.cantidad ?? 1);
    sentencias.push(env.DB.prepare(`INSERT INTO detalle_lista(lista_id, texto_original, cantidad, articulo_id, producto_id, producto_fijado, estado, confianza)
      VALUES(?, 'Agregado por el vendedor', ?, ?, ?, 1, 'CORREGIDO', 1)`).bind(listaId, Math.max(1, Math.trunc(Number.isFinite(n) ? n : 1)), producto.articulo_id, producto.id));
  }
  sentencias.push(env.DB.prepare("UPDATE listas SET estado = 'CONFIRMADA' WHERE id = ?").bind(listaId));
  await env.DB.batch(sentencias);
  return { cambios: lineas.length, omitidas: omitirIds.length, agregados: agregados.length };
}

/** Confirmación por artículo (ruta heredada /confirmar/): correcciones {detalleId: articuloId}, omitidas, cantidades y agregados por artículo. */
export async function confirmarLista(env, listaId, { correcciones = {}, omitidas = [], cantidades = {}, agregados = [] } = {}) {
  if (typeof correcciones !== 'object' || correcciones === null || Array.isArray(correcciones) || typeof cantidades !== 'object' || cantidades === null || Array.isArray(cantidades)
      || !Array.isArray(omitidas) || !Array.isArray(agregados)) throw new HttpError(400, 'Datos inválidos');
  const sentencias = [];
  for (const [detalleId, articuloId] of Object.entries(correcciones)) {
    const detalle = await env.DB.prepare('SELECT texto_original FROM detalle_lista WHERE id = ? AND lista_id = ?').bind(positivoOError(detalleId), listaId).first();
    const articulo = await env.DB.prepare('SELECT id FROM articulo WHERE id = ?').bind(positivoOError(articuloId)).first();
    if (!detalle || !articulo) throw new HttpError(400, 'Datos inválidos');
    sentencias.push(env.DB.prepare("UPDATE detalle_lista SET articulo_id = ?, estado = 'CORREGIDO', confianza = 1 WHERE id = ? AND lista_id = ?").bind(articulo.id, Number(detalleId), listaId));
    const analizada = analizarLinea(detalle.texto_original);
    if (analizada) sentencias.push(env.DB.prepare('INSERT OR IGNORE INTO sinonimos(texto, articulo_id, aprobado) VALUES(?, ?, 0)').bind(normalizar(analizada[1]).slice(0, 120), articulo.id));
  }
  for (const id of omitidas) sentencias.push(env.DB.prepare('DELETE FROM detalle_lista WHERE lista_id = ? AND id = ?').bind(listaId, positivoOError(id)));
  for (const [id, cantidad] of Object.entries(cantidades)) {
    const n = Number(cantidad);
    if (!Number.isFinite(n)) throw new HttpError(400, 'Datos inválidos');
    sentencias.push(env.DB.prepare('UPDATE detalle_lista SET cantidad = ? WHERE id = ? AND lista_id = ?').bind(Math.max(1, Math.trunc(n)), positivoOError(id), listaId));
  }
  for (const extra of agregados) {
    const articulo = await env.DB.prepare('SELECT id FROM articulo WHERE id = ?').bind(positivoOError(extra?.articulo_id)).first();
    if (!articulo) throw new HttpError(400, 'Datos inválidos');
    const n = Number(extra.cantidad ?? 1);
    sentencias.push(env.DB.prepare("INSERT INTO detalle_lista(lista_id, texto_original, cantidad, articulo_id, estado, confianza) VALUES(?, 'Agregado por el vendedor', ?, ?, 'CORREGIDO', 1)")
      .bind(listaId, Math.max(1, Math.trunc(Number.isFinite(n) ? n : 1)), articulo.id));
  }
  sentencias.push(env.DB.prepare("UPDATE listas SET estado = 'CONFIRMADA' WHERE id = ?").bind(listaId));
  await env.DB.batch(sentencias);
  return { correcciones: Object.keys(correcciones).length, omitidas: omitidas.length };
}

// ---------------------------------------------------------------- listas guardadas y reutilización
const like = (t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function listasGuardadas(env, consulta) {
  consulta = String(consulta ?? '').trim().slice(0, 100);
  const params = [];
  let donde = '';
  for (const termino of consulta.split(/\s+/).filter(Boolean)) {
    const l = like(termino);
    const campos = ['l.nombre', 'l.categoria', 'c.nombre', 'cu.nombre', 'cc.nombre'].map((c) => `${c} LIKE ? ESCAPE '\\'`);
    params.push(l, l, l, l, l, l);
    let condicion = `(${campos.join(' OR ')} OR EXISTS (SELECT 1 FROM detalle_lista d WHERE d.lista_id = l.id AND d.texto_original LIKE ? ESCAPE '\\')`;
    if (/^\d+$/.test(termino)) { condicion += ' OR l.anio_escolar = ?'; params.push(Number(termino)); }
    donde += ` AND ${condicion})`;
  }
  const filas = (await env.DB.prepare(`
    SELECT l.id, l.nombre, l.categoria, l.anio_escolar, l.origen, l.reutilizada_de, l.creada_en,
           COALESCE(c.nombre, cc.nombre, '') AS colegio, COALESCE(cu.nombre, '') AS curso,
           (SELECT COUNT(*) FROM detalle_lista d WHERE d.lista_id = l.id) AS lineas
    FROM listas l LEFT JOIN colegio c ON c.id = l.colegio_id LEFT JOIN curso cu ON cu.id = l.curso_id LEFT JOIN colegio cc ON cc.id = cu.colegio_id
    WHERE l.guardada = 1${donde} ORDER BY l.creada_en DESC, l.id DESC LIMIT 50
  `).bind(...params).all()).results ?? [];
  return filas.map((f) => ({ lista_id: f.id, nombre: f.nombre || `Lista ${f.id}`, categoria: f.categoria, anio_escolar: f.anio_escolar,
    colegio: f.colegio, curso: f.curso, creada_en: f.creada_en, lineas: f.lineas }));
}

// ---------------------------------------------------------------- listas escolares precargadas
let listasEscolaresListas = false;   // por isolate: evita repetir la comprobación en cada consulta

/**
 * Deja en «Listas guardadas» las listas escolares de listas_semilla.js que falten (busca por nombre y categoría).
 * Se llama al abrir las listas guardadas: así quedan cargadas solas tras desplegar, sin comandos ni migraciones.
 * Son 4 sentencias en un solo batch (una transacción): el plan Free admite 50 consultas por invocación.
 * Si el catálogo está vacío no hace nada y lo vuelve a intentar en la siguiente consulta.
 */
export async function sembrarListasEscolares(env, vendedorId) {
  if (listasEscolaresListas) return 0;
  const existentes = new Set(((await env.DB.prepare('SELECT nombre FROM listas WHERE guardada = 1 AND categoria = ?')
    .bind(CATEGORIA_LISTAS_ESCOLARES).all()).results ?? []).map((r) => r.nombre));
  const faltan = LISTAS_ESCOLARES.filter((l) => !existentes.has(l.nombre));
  if (!faltan.length) { listasEscolaresListas = true; return 0; }
  if (!await env.DB.prepare('SELECT 1 FROM producto LIMIT 1').first()) return 0;
  const listas = JSON.stringify(faltan.map(({ nombre, colegio, curso, anio_escolar }) => ({ nombre, colegio, curso, anio_escolar })));
  const lineas = JSON.stringify(faltan.flatMap((l) => l.lineas.map(([t, c, a, e, f]) => ({ n: l.nombre, t, c, a, e, f }))));
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO colegio(nombre) SELECT DISTINCT json_extract(value, '$.colegio') FROM json_each(?)").bind(listas),
    env.DB.prepare(`
      INSERT OR IGNORE INTO curso(colegio_id, nombre)
      SELECT c.id, json_extract(j.value, '$.curso') FROM json_each(?) j JOIN colegio c ON c.nombre = json_extract(j.value, '$.colegio')
    `).bind(listas),
    env.DB.prepare(`
      INSERT INTO listas(vendedor_id, origen, estado, creada_en, nombre, categoria, anio_escolar, colegio_id, curso_id, guardada)
      SELECT ?, 'MANUAL', 'EN_REVISION', ?, json_extract(j.value, '$.nombre'), ?, json_extract(j.value, '$.anio_escolar'), c.id, cu.id, 1
      FROM json_each(?) j
      JOIN colegio c ON c.nombre = json_extract(j.value, '$.colegio')
      JOIN curso cu ON cu.colegio_id = c.id AND cu.nombre = json_extract(j.value, '$.curso')
      WHERE NOT EXISTS (SELECT 1 FROM listas x WHERE x.guardada = 1 AND x.categoria = ? AND x.nombre = json_extract(j.value, '$.nombre'))
      ORDER BY j.key DESC
    `).bind(vendedorId, nowIso(), CATEGORIA_LISTAS_ESCOLARES, listas, CATEGORIA_LISTAS_ESCOLARES),
    env.DB.prepare(`
      INSERT INTO detalle_lista(lista_id, texto_original, cantidad, articulo_id, producto_id, estado, confianza)
      SELECT l.id, j.t, j.c, a.id,
             (SELECT p.id FROM producto p WHERE p.articulo_id = a.id ORDER BY p.precio, p.id LIMIT 1),
             CASE WHEN a.id IS NULL THEN 'NO_ENCONTRADO' ELSE j.e END, CASE WHEN a.id IS NULL THEN 0 ELSE j.f END
      FROM (SELECT key AS k, json_extract(value, '$.n') AS n, json_extract(value, '$.t') AS t, json_extract(value, '$.c') AS c,
                   json_extract(value, '$.a') AS an, json_extract(value, '$.e') AS e, json_extract(value, '$.f') AS f FROM json_each(?)) j
      JOIN listas l ON l.id = (SELECT MAX(id) FROM listas WHERE guardada = 1 AND categoria = ? AND nombre = j.n)
      LEFT JOIN articulo a ON a.nombre = j.an AND j.an <> ''
      WHERE NOT EXISTS (SELECT 1 FROM detalle_lista d WHERE d.lista_id = l.id)
      ORDER BY j.k
    `).bind(lineas, CATEGORIA_LISTAS_ESCOLARES),
  ]);
  listasEscolaresListas = true;
  return faltan.length;
}

export async function guardarLista(env, listaId, vendedorId, metadatos) {
  if (!await listaDelVendedor(env, listaId, vendedorId)) throw new HttpError(404, 'Lista no encontrada');
  let colegioId = null, cursoId = null;
  if (metadatos.colegio) {
    colegioId = await obtenerOCrear(env, 'colegio', ['nombre'], [metadatos.colegio]);
    if (metadatos.curso) cursoId = await obtenerOCrear(env, 'curso', ['colegio_id', 'nombre'], [colegioId, metadatos.curso]);
  }
  await env.DB.prepare(`
    UPDATE listas SET nombre = COALESCE(NULLIF(?, ''), nombre), categoria = ?, anio_escolar = ?,
      colegio_id = ?, curso_id = ?, guardada = 1 WHERE id = ? AND vendedor_id = ?
  `).bind(metadatos.nombre, metadatos.categoria, metadatos.anio_escolar, colegioId, cursoId, listaId, vendedorId).run();
}

/** Copia independiente de una lista guardada (de cualquier vendedor) para el vendedor actual: reutiliza sus líneas, sin fotos ni PDF. */
export async function reutilizarLista(env, listaId, vendedorId) {
  const original = await env.DB.prepare('SELECT id FROM listas WHERE id = ? AND guardada = 1').bind(listaId).first();
  if (!original) throw new HttpError(404, 'Lista no encontrada');
  const nueva = await env.DB.prepare(`
    INSERT INTO listas(vendedor_id, origen, estado, creada_en, nombre, categoria, anio_escolar, colegio_id, curso_id, reutilizada_de)
    SELECT ?, l.origen, 'EN_REVISION', ?, l.nombre, l.categoria, l.anio_escolar,
           COALESCE(l.colegio_id, (SELECT colegio_id FROM curso WHERE id = l.curso_id)), l.curso_id, l.id
    FROM listas l WHERE l.id = ? RETURNING id
  `).bind(vendedorId, nowIso(), listaId).first();
  try {
    await env.DB.prepare(`
      INSERT INTO detalle_lista(lista_id, texto_original, cantidad, articulo_id, producto_id, producto_fijado, estado, confianza)
      SELECT ?, texto_original, cantidad, articulo_id, producto_id, producto_fijado, estado, confianza FROM detalle_lista WHERE lista_id = ? ORDER BY id
    `).bind(nueva.id, listaId).run();
  } catch (error) {
    await env.DB.prepare('DELETE FROM listas WHERE id = ?').bind(nueva.id).run();
    throw error;
  }
  return nueva.id;
}

// ---------------------------------------------------------------- ticket y boleta de cotización
export async function generarTicket(env, vendedorId, listaId, referencia = '') {
  if (!await listaDelVendedor(env, listaId, vendedorId)) throw new HttpError(404, 'Lista no encontrada');
  const lineas = (await env.DB.prepare(`
    SELECT d.cantidad, p.id AS producto_id, p.precio FROM detalle_lista d JOIN producto p ON p.id = d.producto_id WHERE d.lista_id = ? ORDER BY d.id
  `).bind(listaId).all()).results ?? [];
  if (!lineas.length) throw new HttpError(422, ['La lista no tiene productos para cotizar.']);
  if (await env.DB.prepare("SELECT 1 FROM ordenes WHERE lista_id = ? AND estado = 'PAGADA' LIMIT 1").bind(listaId).first()) throw new HttpError(422, ['Esta cotización ya fue cobrada.']);
  const gama = await env.DB.prepare("SELECT id FROM gama WHERE nombre = 'ECONOMICA' COLLATE NOCASE").first() ?? await env.DB.prepare('SELECT id FROM gama ORDER BY id LIMIT 1').first();
  if (!gama) throw new HttpError(409, 'No hay gamas configuradas en el catálogo.');
  const total = lineas.reduce((suma, l) => suma + l.precio * l.cantidad, 0);
  const ref = String(referencia ?? '').slice(0, 80);
  let orden = await env.DB.prepare("SELECT id, numero_ticket FROM ordenes WHERE lista_id = ? AND vendedor_id = ? AND estado = 'PENDIENTE' ORDER BY id DESC LIMIT 1").bind(listaId, vendedorId).first();
  const detalles = (ordenId) => lineas.map((l) => env.DB.prepare('INSERT INTO detalle_orden(orden_id, producto_id, cantidad, precio_unitario) VALUES(?, ?, ?, ?)').bind(ordenId, l.producto_id, l.cantidad, l.precio));
  if (orden) {   // se vuelve a generar: mismo ticket, líneas actualizadas
    await env.DB.batch([
      env.DB.prepare('DELETE FROM detalle_orden WHERE orden_id = ?').bind(orden.id), ...detalles(orden.id),
      env.DB.prepare('UPDATE ordenes SET total = ?, referencia = ?, gama_id = ? WHERE id = ?').bind(total, ref, gama.id, orden.id),
    ]);
  } else {
    orden = await env.DB.prepare(`INSERT INTO ordenes(numero_ticket, lista_id, gama_id, vendedor_id, estado, total, creada_en, referencia)
      VALUES(?, ?, ?, ?, 'PENDIENTE', ?, ?, ?) RETURNING id`).bind(`TMP-${crypto.randomUUID()}`, listaId, gama.id, vendedorId, total, nowIso(), ref).first();
    await env.DB.batch([
      env.DB.prepare("UPDATE ordenes SET numero_ticket = 'T-' || printf('%04d', id) WHERE id = ?").bind(orden.id), ...detalles(orden.id),
    ]);
  }
  return { ordenId: orden.id, total };
}

export async function boletaDe(env, { ordenId = null, ticket = null, vendedorId = null }) {
  const orden = await env.DB.prepare(`
    SELECT o.id, o.numero_ticket, o.estado, o.referencia, o.total, o.creada_en, o.pagada_en, u.username AS vendedor, g.nombre AS gama
    FROM ordenes o JOIN users u ON u.id = o.vendedor_id JOIN gama g ON g.id = o.gama_id
    WHERE ${ordenId ? 'o.id = ?' : 'o.numero_ticket = ?'} ${vendedorId ? 'AND o.vendedor_id = ?' : ''}
  `).bind(ordenId ?? ticket, ...(vendedorId ? [vendedorId] : [])).first();
  if (!orden) throw new HttpError(404, 'Ticket no encontrado');
  const lineas = ((await env.DB.prepare(`
    SELECT d.cantidad, p.nombre, p.sku, p.codigo_barras, d.precio_unitario FROM detalle_orden d JOIN producto p ON p.id = d.producto_id WHERE d.orden_id = ? ORDER BY d.id
  `).bind(orden.id).all()).results ?? []).map((l) => ({ cantidad: l.cantidad, nombre: reparar(l.nombre), sku: l.sku, codigo_barras: l.codigo_barras,
    precio_unitario: l.precio_unitario, subtotal: l.cantidad * l.precio_unitario }));
  return { numero_ticket: orden.numero_ticket, estado: orden.estado, referencia: orden.referencia, fecha: orden.creada_en, pagada_en: orden.pagada_en ?? null,
    vendedor: orden.vendedor, gama: orden.gama, lineas, total: orden.total, ...totales(orden.total) };
}
