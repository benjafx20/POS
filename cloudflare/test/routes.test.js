import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { crearD1, sembrar } from './helpers/d1.js';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]);
const PDF = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n');
const entorno = (extra = {}) => { const d = crearD1(); sembrar(d.db); return { db: d.db, env: { ...d.env, GEMINI_API_KEY: 'clave-de-prueba', GEMINI_RETRY_BASE_MS: 1, POS_INTEGRATION_TOKEN: 'token-pos', ...extra } }; };

async function llamar(env, path, { method = 'GET', sesion = 'tok1', body, form, csrf = true, headers = {} } = {}) {
  const cabeceras = { ...(sesion ? { cookie: `sessionid=${sesion}; csrftoken=csrf` } : {}), ...(csrf && sesion ? { 'x-csrftoken': 'csrf' } : {}), ...headers };
  if (body !== undefined) cabeceras['content-type'] = 'application/json';
  const respuesta = await worker.fetch(new Request(`https://analizador.test${path}`, { method, headers: cabeceras, body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) }), env);
  return { status: respuesta.status, datos: await respuesta.json().catch(() => null) };
}
const archivo = (bytes, nombre = 'lista.png') => new File([bytes], nombre);
const formulario = (archivos, extra = {}) => { const f = new FormData(); for (const a of archivos) f.append('archivos', a); for (const [k, v] of Object.entries(extra)) f.set(k, v); return f; };

/** Sustituye fetch (Gemini) durante una prueba y devuelve las llamadas recibidas. */
async function conGemini(respuestas, prueba) {
  const original = globalThis.fetch;
  const llamadas = [];
  globalThis.fetch = async (url, init) => {
    llamadas.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers });
    const r = respuestas[Math.min(llamadas.length - 1, respuestas.length - 1)];
    return new Response(JSON.stringify(r.cuerpo), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  try { await prueba(llamadas); } finally { globalThis.fetch = original; }
}
const lectura = (lineas) => ({ cuerpo: { candidates: [{ content: { parts: [{ text: JSON.stringify(lineas) }] } }] } });

test('escanear: fotos y varios PDF van juntos a Gemini como una sola lista', async () => {
  const { env, db } = entorno();
  await conGemini([lectura(['3 cuadernos universitarios', '10 lápices grafito HB', '1 regla 30cm'])], async (llamadas) => {
    const r = await llamar(env, '/api/listas/escanear/', { method: 'POST', form: formulario([
      archivo(PNG), archivo(PDF, 'lista-1.pdf'), archivo(PNG, 'foto-2.png'), archivo(PDF, 'lista-2.pdf'),
    ], { nombre: '1° Básico', colegio: 'Los Alerces', curso: '1° A', anio_escolar: '2026' }) });
    assert.equal(r.status, 201);
    assert.equal(r.datos.origen, 'FOTO');
    assert.deepEqual([r.datos.nombre, r.datos.colegio, r.datos.curso, r.datos.anio_escolar], ['1° Básico', 'Los Alerces', '1° A', 2026]);
    assert.equal(r.datos.lineas.length, 3);
    assert.equal(r.datos.total, 3 * 1900 + 10 * 100 + 1200);
    assert.equal(llamadas.length, 1);
    const partes = llamadas[0].body.contents[0].parts;
    assert.deepEqual(partes.slice(1).map((p) => p.inline_data.mime_type), [
      'image/png', 'application/pdf', 'image/png', 'application/pdf',
    ]);
    assert.match(partes[0].text, /uno o más PDF/);
    assert.match(partes[0].text, /una sola lista completa/);
    assert.equal(llamadas[0].headers['x-goog-api-key'], 'clave-de-prueba');
    assert.ok(!llamadas[0].url.includes('clave-de-prueba'), 'la clave va en cabecera, no en la URL');
  });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type = 'lista_escaneada'").get().n, 1);
});

test('escanear: validaciones de archivos, catálogo, rol y CSRF', async () => {
  const { env, db } = entorno();
  const enviar = (archivos, opciones = {}) => llamar(env, '/api/listas/escanear/', { method: 'POST', form: formulario(archivos), ...opciones });
  assert.equal((await enviar([])).status, 400);
  assert.equal((await enviar(Array.from({ length: 6 }, () => archivo(PNG)))).status, 400);
  assert.equal((await enviar([archivo(new TextEncoder().encode('no es una imagen'), 'x.png')])).status, 400);
  assert.equal((await enviar([archivo(new Uint8Array(5 * 1024 * 1024 + 1).fill(1), 'grande.png')])).status, 413);
  const grandes = [1, 2, 3].map(() => { const b = new Uint8Array(5 * 1024 * 1024); b.set(PNG); return archivo(b); });
  assert.equal((await enviar(grandes)).status, 413, 'el total supera 12 MB');
  assert.equal((await enviar([archivo(PNG)], { csrf: false })).status, 403);
  assert.equal((await enviar([archivo(PNG)], { sesion: null })).status, 401);
  assert.equal((await enviar([archivo(PNG)], { sesion: 'tok4' })).status, 403, 'un cajero no puede escanear listas');
  const sinClave = entorno({ GEMINI_API_KEY: '' });
  const r = await llamar(sinClave.env, '/api/listas/escanear/', { method: 'POST', form: formulario([archivo(PNG)]) });
  assert.deepEqual([r.status, r.datos.alternativa], [503, 'manual']);
  db.exec('DELETE FROM detalle_lista; DELETE FROM producto; DELETE FROM articulo;');
  const vacio = await enviar([archivo(PNG)]);
  assert.equal(vacio.status, 409);
  assert.match(vacio.datos.detalle, /catálogo está vacío/);
});

test('escanear: Gemini reintenta ante 429/503 y, si sigue fallando, ofrece el ingreso manual', async () => {
  const { env } = entorno();
  const fallo = (status, mensaje) => ({ status, cuerpo: { error: { message: mensaje } } });
  await conGemini([fallo(429, 'cuota'), fallo(503, 'saturado'), lectura(['1 regla 30cm'])], async (llamadas) => {
    const r = await llamar(env, '/api/listas/escanear/', { method: 'POST', form: formulario([archivo(PNG)]) });
    assert.equal(r.status, 201);
    assert.equal(llamadas.length, 3);
  });
  await conGemini([fallo(503, 'saturado')], async (llamadas) => {
    const r = await llamar(env, '/api/listas/escanear/', { method: 'POST', form: formulario([archivo(PNG)]) });
    assert.deepEqual([r.status, r.datos.alternativa], [503, 'manual']);
    assert.match(r.datos.detalle, /HTTP 503.*saturado.*3 intentos/);
    assert.equal(llamadas.length, 3);
  });
  await conGemini([fallo(400, 'clave inválida')], async (llamadas) => {
    const r = await llamar(env, '/api/listas/escanear/', { method: 'POST', form: formulario([archivo(PNG)]) });
    assert.equal(r.status, 503);
    assert.equal(llamadas.length, 1, 'un error distinto de 429/503 no se reintenta');
  });
  await conGemini([{ cuerpo: { candidates: [{ content: { parts: [{ text: '"no es una lista"' }] } }] } }], async () => {
    assert.equal((await llamar(env, '/api/listas/escanear/', { method: 'POST', form: formulario([archivo(PNG)]) })).status, 503);
  });
});

test('flujo completo del vendedor y lectura del ticket por el POS mediante la API de integración', async () => {
  const { env, db } = entorno();
  let r = await llamar(env, '/api/listas/manual/', { method: 'POST', body: { lineas: ['3 cuadernos universitarios', '10 lápices grafito HB', '2 pegamento en barra'], nombre: 'Prueba' } });
  assert.equal(r.status, 201);
  const id = r.datos.lista_id;
  const [cuaderno, , pegamento] = r.datos.lineas;
  assert.equal((await llamar(env, `/api/listas/${id}/`)).datos.lineas.length, 3);
  r = await llamar(env, '/api/listas/productos/?q=lapiz%20azul');
  assert.deepEqual(r.datos.resultados.map((p) => p.sku), ['LP-3', 'LP-1']);
  r = await llamar(env, `/api/listas/${id}/editar/`, { method: 'POST', body: { lineas: [{ id: pegamento.id, producto_id: 6, confirmar: true }, { id: cuaderno.id, cantidad: 4 }] } });
  assert.deepEqual([r.status, r.datos.estado], [200, 'CONFIRMADA']);
  r = await llamar(env, `/api/listas/${id}/boleta/`, { method: 'POST', body: { referencia: 'Familia Pérez' } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.datos.numero_ticket, r.datos.estado, r.datos.referencia, r.datos.total], ['T-0001', 'PENDIENTE', 'Familia Pérez', 4 * 1900 + 1000 + 1400]);
  r = await llamar(env, '/api/ordenes/T-0001/');
  assert.equal(r.datos.items.length, 3);
  assert.equal((await llamar(env, '/api/ordenes/T-0001/boleta/')).datos.total, 10000);
  assert.equal((await llamar(env, '/api/ordenes/T-0001/', { sesion: 'tok2' })).status, 404, 'otro vendedor no ve el ticket');
  assert.equal((await llamar(env, '/api/ordenes/T-0001/pagar/', { method: 'POST' })).status, 404, 'el cobro ya no existe en esta app');
  // El POS (otra aplicación) lee el ticket y marca la venta; contrato sin cambios.
  const pos = { authorization: 'Bearer token-pos' };
  r = await llamar(env, '/api/integracion/ordenes/T-0001/', { sesion: null, headers: pos });
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.datos).sort(), ['creada_en', 'estado', 'items', 'numero_ticket', 'total_cotizado']);
  assert.deepEqual(r.datos.items[0], { sku: 'CU-001', codigo_barras: '780100000001', nombre: 'Cuaderno universitario económico', cantidad: 4, precio_cotizado: 1900 });
  assert.equal((await llamar(env, '/api/integracion/ordenes/T-0001/', { sesion: null })).status, 401);
  r = await llamar(env, '/api/integracion/ordenes/T-0001/vendida/', { method: 'POST', sesion: null, headers: pos, body: { venta_id: 321 } });
  assert.deepEqual([r.status, r.datos.estado], [200, 'PAGADA']);
  assert.equal(db.prepare('SELECT stock FROM producto WHERE id = 1').get().stock, 100, 'el stock lo maneja el POS');
  assert.equal((await llamar(env, '/api/ordenes/T-0001/boleta/')).datos.estado, 'PAGADA');
  assert.equal((await llamar(env, `/api/listas/${id}/boleta/`, { method: 'POST', body: {} })).status, 422, 'una cotización cobrada no se vuelve a generar');
});

test('guardar una lista después de analizarla es opcional, permite reutilizarla y asocia códigos por API', async () => {
  const { env } = entorno();
  const meta = { nombre: 'Base 1° A', colegio: 'Los Alerces', anio_escolar: 2026 };
  const base = await llamar(env, '/api/listas/manual/', { method: 'POST', body: { lineas: ['2 cuadernos universitarios'], ...meta } });
  assert.equal(base.datos.guardada, false);
  let r = await llamar(env, '/api/listas/guardadas/?q=alerces', { sesion: 'tok2' });
  assert.deepEqual(r.datos.resultados, []);
  assert.equal((await llamar(env, `/api/listas/guardadas/${base.datos.lista_id}/usar/`, { method: 'POST', sesion: 'tok2', body: {} })).status, 404);
  assert.equal((await llamar(env, `/api/listas/${base.datos.lista_id}/guardar/`, { method: 'POST', sesion: 'tok2', body: meta })).status, 404);
  r = await llamar(env, `/api/listas/${base.datos.lista_id}/guardar/`, { method: 'POST', body: meta });
  assert.deepEqual([r.status, r.datos.guardada, r.datos.nombre, r.datos.colegio], [200, true, 'Base 1° A', 'Los Alerces']);
  r = await llamar(env, '/api/listas/guardadas/?q=alerces', { sesion: 'tok2' });
  assert.deepEqual(r.datos.resultados.map((l) => [l.lista_id, l.nombre, l.lineas]), [[base.datos.lista_id, 'Base 1° A', 1]]);
  r = await llamar(env, `/api/listas/guardadas/${base.datos.lista_id}/usar/`, { method: 'POST', sesion: 'tok2', body: {} });
  assert.deepEqual([r.status, r.datos.origen, r.datos.lineas.length], [201, 'REUTILIZADA', 1]);
  assert.equal((await llamar(env, `/api/listas/${base.datos.lista_id}/`, { sesion: 'tok2' })).status, 404, 'abrir una lista ajena directamente sigue prohibido');
  assert.equal((await llamar(env, '/api/listas/guardadas/9999/usar/', { method: 'POST', body: {} })).status, 404);
  r = await llamar(env, '/api/listas/productos/8/codigo/', { method: 'POST', body: { codigo: '7809999000011' } });
  assert.equal(r.status, 200);
  assert.equal((await llamar(env, '/api/listas/productos/?q=7809999000011')).datos.resultados[0].sku, 'LP-2');
  assert.equal((await llamar(env, '/api/listas/productos/7/codigo/', { method: 'POST', body: { codigo: '7809999000011' } })).status, 409);
  assert.equal((await llamar(env, '/api/listas/productos/8/codigo/', { method: 'POST', body: { codigo: 'x' } })).status, 400);
  assert.equal((await llamar(env, '/api/listas/buscar/?q=lapis')).status, 200);
});

test('búsqueda, revisión y cotización muestran el stock actual del POS y fallan explícitamente si no responde', async () => {
  const { env } = entorno({
    POS_API_URL: 'https://pos.test',
    POS_INTEGRATION_TOKEN: 'token-pos',
  });
  env.POS = {
    async fetch(url, init) {
      assert.equal(String(url), 'https://pos.test/api/integracion/stock');
      assert.equal(init.headers.Authorization, 'Bearer token-pos');
      const request = JSON.parse(init.body);
      return new Response(JSON.stringify({
        results: request.items.map((item, index) => ({
          index, found: true, active: true,
          stock: item.sku === 'LG-001' ? 1 : 50,
          price_clp: 100,
        })),
      }), { status: 200 });
    },
  };
  let response = await llamar(env, '/api/listas/manual/', {
    method: 'POST',
    body: { lineas: ['2 lápices grafito HB'] },
  });
  assert.equal(response.status, 201);
  assert.deepEqual([
    response.datos.lineas[0].producto.stock,
    response.datos.lineas[0].producto.stock_pos_verified,
    response.datos.lineas[0].producto.stock_pos_available,
  ], [1, true, true]);

  // La cotización por gama (legacy) ya no existe: se verifica el mismo stock del POS en la pantalla de revisión (GET de la lista).
  response = await llamar(env, `/api/listas/${response.datos.lista_id}/`);
  assert.equal(response.status, 200);
  assert.deepEqual([
    response.datos.lineas[0].producto.stock,
    response.datos.lineas[0].producto.stock_pos_verified,
    response.datos.lineas[0].producto.stock_pos_available,
  ], [1, true, true]);

  response = await llamar(env, '/api/listas/productos/?q=lapiz%20grafito');
  assert.equal(response.status, 200);
  assert.equal(response.datos.resultados.find((item) => item.sku === 'LG-001').stock, 1);

  env.POS.fetch = async () => new Response(JSON.stringify({ detalle: 'No autorizado.' }), { status: 401 });
  response = await llamar(env, '/api/listas/productos/?q=lapiz%20grafito');
  assert.equal(response.status, 503);
  assert.match(response.datos.detalle, /HTTP 401.*consultar el stock/);
});

test('datos inválidos devuelven 400; cajeros no usan rutas de vendedor y administradores sí', async () => {
  const { env } = entorno();
  const crear = (cuerpo) => llamar(env, '/api/listas/manual/', { method: 'POST', body: cuerpo });
  assert.equal((await crear({ lineas: 'x' })).status, 400);
  assert.equal((await crear({ lineas: ['1 regla'], anio_escolar: 'abc' })).status, 400);
  assert.equal((await crear({ lineas: ['1 regla'], curso: '1° A' })).status, 400);
  assert.equal((await crear({ lineas: [''] })).status, 422);
  const lista = (await crear({ lineas: ['1 regla 30cm'] })).datos.lista_id;
  assert.equal((await llamar(env, `/api/listas/${lista}/editar/`, { method: 'POST', body: [] })).status, 400);
  assert.equal((await llamar(env, `/api/listas/${lista}/editar/`, { method: 'POST', body: { lineas: [{ id: 9999 }] } })).status, 400);
  assert.equal((await llamar(env, `/api/listas/${lista}/confirmar/`, { method: 'POST', body: { correcciones: [] } })).status, 400);
  assert.equal((await llamar(env, '/api/listas/999/boleta/', { method: 'POST', body: {} })).status, 404);
  for (const sesion of ['tok4']) {
    for (const [metodo, ruta] of [['GET', `/api/listas/${lista}/`], ['POST', `/api/listas/${lista}/boleta/`], ['GET', '/api/listas/productos/?q=lapiz'], ['GET', '/api/listas/guardadas/'], ['GET', '/api/ordenes/T-0001/']]) {
      assert.equal((await llamar(env, ruta, { method: metodo, sesion, body: metodo === 'POST' ? {} : undefined })).status, 403, `${sesion} ${ruta}`);
    }
  }
  const adminList = await llamar(env, '/api/listas/manual/', {
    method: 'POST', sesion: 'tok3', body: { lineas: ['1 regla 30cm'] },
  });
  assert.equal(adminList.status, 201);
  assert.equal((await llamar(env, '/api/listas/productos/?q=lapiz', { sesion: 'tok3' })).status, 200);
});

test('la administración ya no asigna el rol Cajero', async () => {
  const { env } = entorno();
  const usuario = (role) => ({ username: 'nuevo', role, password: 'Clave-larga-123!', confirm_password: 'Clave-larga-123!' });
  const crear = await llamar(env, '/api/admin/users', { method: 'POST', sesion: 'tok3', body: usuario('Cajero') });
  assert.equal(crear.status, 400);
  assert.match(crear.datos.detalle, /rol no es válido/);
  const ok = await llamar(env, '/api/admin/users', { method: 'POST', sesion: 'tok3', body: usuario('Vendedor') });
  assert.equal(ok.status, 201, JSON.stringify(ok.datos));
});
