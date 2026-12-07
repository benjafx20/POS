// Lectura de listas con Gemini: hasta cinco fotos y/o PDF en una sola lista.
export const MAX_ARCHIVOS = 5;
export const MAX_BYTES = 5 * 1024 * 1024;
export const MAX_BYTES_TOTALES = 12 * 1024 * 1024;
export const MAX_LINEAS = 100;
const MAX_INTENTOS = 3;

export const PROMPT = 'Los archivos adjuntos muestran una lista de útiles escolares; pueden ser una o más fotos '
  + 'y/o uno o más PDF, y juntos representan una sola lista completa en el orden entregado. Devuelve SOLO '
  + 'un arreglo JSON de textos, uno por cada ítem, con la cantidad al inicio si aparece '
  + '(ejemplo: "3 cuadernos universitarios 100 hojas"). '
  + 'Combina los ítems de todos los archivos y no repitas ítems que aparezcan en más de un archivo. '
  + 'No incluyas nombres de personas, colegios, fechas ni títulos: solo los ítems.';

export class LectorError extends Error {}

/** Tipo MIME según la firma del contenido, no el nombre del archivo. */
export function detectarMime(bytes) {
  const d = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (d[0] === 0xff && d[1] === 0xd8 && d[2] === 0xff) return 'image/jpeg';
  if (d.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10].every((v, i) => d[i] === v)) return 'image/png';
  if (d.length >= 12 && String.fromCharCode(...d.slice(0, 4)) === 'RIFF' && String.fromCharCode(...d.slice(8, 12)) === 'WEBP') return 'image/webp';
  const cabecera = String.fromCharCode(...d.slice(0, 1024));
  if (cabecera.includes('%PDF-')) return 'application/pdf';
  return null;
}

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const pausa = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** entradas: [{ mime, bytes }]. Devuelve la lista de textos que lee Gemini. */
export async function extraerLineas(env, entradas, { esperar = pausa } = {}) {
  if (!env.GEMINI_API_KEY) throw new LectorError('Falta configurar GEMINI_API_KEY');
  const partes = [{ text: PROMPT }];
  for (const { mime, bytes } of entradas) {
    if (detectarMime(bytes) !== mime) throw new LectorError('El archivo no coincide con su tipo declarado');
    partes.push({ inline_data: { mime_type: mime, data: toBase64(bytes) } });
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL || 'gemini-2.5-flash')}:generateContent`;
  const cuerpo = JSON.stringify({ contents: [{ parts: partes }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } });
  let datos;
  for (let intento = 0; intento < MAX_INTENTOS; intento += 1) {
    let respuesta;
    try {
      respuesta = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: cuerpo });
    } catch {
      throw new LectorError('No se pudo contactar al servicio de lectura');
    }
    if (!respuesta.ok) {
      if ([429, 503].includes(respuesta.status) && intento < MAX_INTENTOS - 1) { await esperar(2 ** intento * Number(env.GEMINI_RETRY_BASE_MS ?? 1000)); continue; }
      let detalle = respuesta.statusText || 'error';
      try { detalle = (await respuesta.json())?.error?.message || detalle; } catch { /* sin cuerpo JSON */ }
      if ([429, 503].includes(respuesta.status)) detalle += ` (tras ${MAX_INTENTOS} intentos; vuelve a probar en unos segundos)`;
      throw new LectorError(`Gemini respondió HTTP ${respuesta.status}: ${detalle}`);
    }
    try { datos = await respuesta.json(); } catch { throw new LectorError('Gemini devolvió una respuesta ilegible'); }
    break;
  }
  let lineas;
  try { lineas = JSON.parse(datos.candidates[0].content.parts[0].text); } catch { throw new LectorError('Respuesta inesperada del servicio de lectura'); }
  if (!Array.isArray(lineas)) throw new LectorError('Respuesta inesperada del servicio de lectura');
  return lineas.map((linea) => String(linea).trim()).filter(Boolean).slice(0, MAX_LINEAS);
}
