// Procesamiento de texto de las listas: port fiel de listas/texto.py (analizador Django vigente). Funciones puras.
export const UMBRAL_RECONOCIDO = 0.80;
export const UMBRAL_DUDOSO = 0.55;

const VINETAS = /^[\s\-*\u2022\u25cf]+/;
const NUMERACION = /^\d{1,2}[.)]\s+/;
const CANTIDAD = /^(?:(\d{1,3})\s*[xX]?\s+|[xX]\s*(\d{1,3})\s+)?(.+)$/s;

/** Devuelve [cantidad, descripcion] o null si la línea está vacía. Sin cantidad se asume 1. */
export function analizarLinea(texto) {
  let limpio = String(texto ?? '').trim().replace(VINETAS, '');
  limpio = limpio.replace(NUMERACION, '').trim();
  if (!limpio) return null;
  const m = CANTIDAD.exec(limpio);
  const cantidad = m[1] || m[2];
  const descripcion = m[3].trim();
  if (!descripcion) return null;
  return [cantidad ? parseInt(cantidad, 10) : 1, descripcion];
}

// Bytes 0x80-0x9F de Mac Roman (el catálogo viene con esa codificación mal leída como Latin-1).
const MAC_0x80_0x9F = 'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü';
const MAC_EXTRA = { 'ç': 'Á', 'î': 'Ó', 'ê': 'Í', '¼': 'º' };

/** Corrige caracteres rotos del catálogo. Solo para mostrar y buscar: no modifica los datos. */
export function reparar(texto) {
  let salida = '';
  for (const ch of String(texto ?? '')) {
    const code = ch.codePointAt(0);
    if (code >= 0x80 && code <= 0x9f) salida += MAC_0x80_0x9F[code - 0x80];
    else if (ch in MAC_EXTRA) salida += MAC_EXTRA[ch];
    else if (ch === 'Ë') salida += 'Á';
    else salida += ch;
  }
  return salida;
}

function singular(palabra) {
  if (palabra.length <= 3) return palabra;
  if (palabra.endsWith('ces')) return `${palabra.slice(0, -3)}z`;
  if (/(les|res|nes|des)$/.test(palabra) && palabra.length > 4) return palabra.slice(0, -2);
  if (palabra.endsWith('s')) return palabra.slice(0, -1);
  return palabra;
}

const ABREV = { cuad: 'cuaderno', cuader: 'cuaderno', univ: 'universitario', pegam: 'pegamento', gr: 'g', grs: 'g', cms: 'cm', hjs: 'hojas' };

/** Minúsculas, sin tildes, sin plurales simples, con medidas separadas y abreviaturas expandidas. */
export function normalizar(texto) {
  let t = String(texto ?? '').toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '');
  t = t.replace(/(\d)([a-z])/g, '$1 $2').replace(/([a-z])(\d)/g, '$1 $2');
  t = t.replace(/[^a-z0-9 ]/g, ' ');
  t = t.replace(/(\d)\s+h\b/g, '$1 hojas');
  return t.split(/\s+/).filter(Boolean).map((p) => singular(p)).map((p) => ABREV[p] ?? p).join(' ');
}

// ---- Equivalente de difflib.SequenceMatcher(None, a, b).ratio() (sin "junk", cadenas cortas) ----
function longestMatch(a, b, b2j, alo, ahi, blo, bhi) {
  let besti = alo, bestj = blo, bestsize = 0;
  let j2len = new Map();
  for (let i = alo; i < ahi; i += 1) {
    const newj2len = new Map();
    for (const j of b2j.get(a[i]) ?? []) {
      if (j < blo) continue;
      if (j >= bhi) break;
      const k = (j2len.get(j - 1) ?? 0) + 1;
      newj2len.set(j, k);
      if (k > bestsize) { besti = i - k + 1; bestj = j - k + 1; bestsize = k; }
    }
    j2len = newj2len;
  }
  return [besti, bestj, bestsize];
}

export function ratio(a, b) {
  if (a.length + b.length === 0) return 1;
  const b2j = new Map();
  for (let j = 0; j < b.length; j += 1) { if (!b2j.has(b[j])) b2j.set(b[j], []); b2j.get(b[j]).push(j); }
  let matches = 0;
  const queue = [[0, a.length, 0, b.length]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop();
    const [i, j, k] = longestMatch(a, b, b2j, alo, ahi, blo, bhi);
    if (k) {
      matches += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return (2 * matches) / (a.length + b.length);
}

export function similitud(descripcion, nombreArticulo) {
  const a = normalizar(descripcion);
  const b = normalizar(nombreArticulo);
  if (!a || !b) return 0;
  const tokensA = new Set(a.split(' '));
  const tokensB = new Set(b.split(' '));
  const comunes = [...tokensA].filter((t) => tokensB.has(t)).length;
  let puntaje = Math.max(ratio(a, b), 0.85 * (comunes / tokensB.size));
  const numsA = new Set([...tokensA].filter((t) => /^\d+$/.test(t)));
  const numsB = new Set([...tokensB].filter((t) => /^\d+$/.test(t)));
  const distintos = numsA.size !== numsB.size || [...numsA].some((n) => !numsB.has(n));
  // Medidas o cantidades distintas (15 cm frente a 30 cm): nunca se reconoce sola.
  if (numsA.size && numsB.size && distintos) puntaje = Math.min(puntaje, 0.70);
  return puntaje;
}

/** round(x, 2) de Python: sobre el valor decimal exacto del double y con empate al par. */
export function pyRound2(x) {
  const exacto = Math.abs(x).toFixed(40);
  const [entero, fraccion] = exacto.split('.');
  const dos = fraccion.slice(0, 2);
  const resto = fraccion.slice(2);
  let centesimas = Number(entero) * 100 + Number(dos);
  const primero = Number(resto[0]);
  const masCeros = /^0*$/.test(resto.slice(1));
  if (primero > 5 || (primero === 5 && !masCeros) || (primero === 5 && masCeros && centesimas % 2 === 1)) centesimas += 1;
  return (x < 0 ? -centesimas : centesimas) / 100;
}

/** articulos: [[id, nombre], ...]; sinonimos: Map|objeto {textoNormalizado: articuloId} (solo aprobados).
 *  Devuelve [articuloId | null, estado, confianza]. */
export function emparejar(descripcion, articulos, sinonimos = {}) {
  const clave = normalizar(descripcion);
  const sin = sinonimos instanceof Map ? sinonimos : new Map(Object.entries(sinonimos));
  if (sin.has(clave)) return [sin.get(clave), 'RECONOCIDO', 1.0];
  let mejorId = null, mejor = 0, mejorN = 0;
  for (const [id, nombre] of articulos) {
    const s = similitud(descripcion, nombre);
    const n = normalizar(nombre).split(' ').filter(Boolean).length;
    if (s > mejor || (s === mejor && n > mejorN)) { mejorId = id; mejor = s; mejorN = n; }
  }
  mejor = pyRound2(mejor);
  if (mejor >= UMBRAL_RECONOCIDO) return [mejorId, 'RECONOCIDO', mejor];
  if (mejor >= UMBRAL_DUDOSO) return [mejorId, 'DUDOSO', mejor];
  return [null, 'NO_ENCONTRADO', mejor];
}
