// Carga listas escolares en «Listas guardadas» del analizador usando su propia API (ingreso manual + guardar).
// El emparejamiento con el catálogo lo hace el Worker, igual que cuando un vendedor escribe la lista a mano.
//
//   node scripts/import-listas.mjs <URL_DEL_ANALIZADOR> <usuario_vendedor> [archivo.json] [--dry-run]   (por defecto: seed/listas/listas_2026.json)
//
// La contraseña se pide sin mostrarla (o se lee de la variable LISTAS_CLAVE). El usuario debe tener rol Vendedor.
// Es seguro repetirlo: una lista guardada con el mismo nombre, colegio y curso se salta.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const [base, usuario, archivo = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "seed", "listas", "listas_2026.json")] = args.filter((a) => a !== '--dry-run');
if (!base || !/^https?:\/\//.test(base) || !usuario) {
  console.error('Uso: node scripts/import-listas.mjs https://TU-ANALIZADOR.workers.dev <usuario_vendedor> [listas.json] [--dry-run]');
  process.exit(2);
}
const root = base.replace(/\/+$/, '');
const { listas } = JSON.parse(await readFile(archivo, 'utf8'));

function readHidden(prompt) {
  if (process.env.LISTAS_CLAVE) return Promise.resolve(process.env.LISTAS_CLAVE);
  const input = process.stdin;
  if (!input.isTTY) throw new Error('Se requiere una terminal interactiva (o la variable LISTAS_CLAVE).');
  process.stdout.write(prompt);
  return new Promise((resolve) => {
    let value = '';
    input.setRawMode(true); input.resume(); input.setEncoding('utf8');
    input.on('data', function onData(ch) {
      if (ch === '\u0003') process.exit(130);
      if (ch === '\r' || ch === '\n') { input.setRawMode(false); input.pause(); input.removeListener('data', onData); process.stdout.write('\n'); resolve(value); }
      else if (ch === '\u007f') value = value.slice(0, -1);
      else value += ch;
    });
  });
}

const cookies = {};
function guardarCookies(res) {
  for (const linea of res.headers.getSetCookie?.() ?? []) {
    const [par] = linea.split(';');
    const i = par.indexOf('=');
    cookies[par.slice(0, i).trim()] = par.slice(i + 1).trim();
  }
}
async function api(ruta, { method = 'GET', body } = {}) {
  const res = await fetch(`${root}${ruta}`, {
    method,
    headers: {
      cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' && cookies.csrftoken ? { 'x-csrftoken': cookies.csrftoken, referer: `${root}/` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  guardarCookies(res);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${ruta} → HTTP ${res.status}: ${data.detalle ?? JSON.stringify(data)}`);
  return data;
}

if (dryRun) {
  for (const l of listas) console.log(`${String(l.lineas.length).padStart(3)} líneas  ${l.nombre}  (${l.colegio} / ${l.curso} / ${l.anio_escolar})`);
  console.log(`\n${listas.length} listas; no se envió nada (--dry-run).`);
  process.exit(0);
}

await api('/api/auth/csrf/');
const clave = await readHidden(`Contraseña de ${usuario}: `);
const yo = await api('/api/auth/entrar/', { method: 'POST', body: { usuario, clave } });
if (yo.rol !== 'Vendedor') throw new Error(`El usuario ${usuario} tiene rol ${yo.rol}; se necesita un Vendedor.`);

const resumen = [];
for (const l of listas) {
  const metadatos = { nombre: l.nombre, categoria: l.categoria, colegio: l.colegio, curso: l.curso, anio_escolar: l.anio_escolar };
  const existentes = (await api(`/api/listas/guardadas/?q=${encodeURIComponent(l.nombre)}`)).resultados ?? [];
  if (existentes.some((e) => e.nombre === l.nombre && e.colegio === l.colegio && e.curso === l.curso)) {
    console.log(`= ya estaba: ${l.nombre}`);
    continue;
  }
  const creada = await api('/api/listas/manual/', { method: 'POST', body: { lineas: l.lineas, ...metadatos } });
  await api(`/api/listas/${creada.lista_id}/guardar/`, { method: 'POST', body: metadatos });
  const cuenta = (estado) => creada.lineas.filter((x) => x.estado === estado).length;
  resumen.push([l.nombre, creada.lineas.length, cuenta('RECONOCIDO'), cuenta('DUDOSO'), cuenta('NO_ENCONTRADO')]);
  console.log(`+ guardada #${creada.lista_id}: ${l.nombre} — ${creada.lineas.length} líneas (${cuenta('RECONOCIDO')} reconocidas, ${cuenta('DUDOSO')} dudosas, ${cuenta('NO_ENCONTRADO')} sin encontrar)`);
}
await api('/api/auth/salir/', { method: 'POST' }).catch(() => {});
console.log(`\nListo: ${resumen.length} listas nuevas guardadas.`);
