export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export function detectImageType(bytes, declaredType) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let actual = null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) actual = 'image/jpeg';
  if (data.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10].every((v, i) => data[i] === v)) actual = 'image/png';
  if (data.length >= 12 && String.fromCharCode(...data.slice(0, 4)) === 'RIFF'
      && String.fromCharCode(...data.slice(8, 12)) === 'WEBP') actual = 'image/webp';
  return actual && actual === declaredType ? actual : null;
}

export function normalizeText(value) {
  return String(value ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function parseListLine(value) {
  const line = String(value ?? '').trim().slice(0, 200);
  const match = line.match(/^\s*(\d{1,3})\s*[xX×]?\s+(.+?)\s*$/);
  return {
    cantidad: match ? Math.max(1, Number(match[1])) : 1,
    descripcion: (match ? match[2] : line).slice(0, 200),
  };
}
