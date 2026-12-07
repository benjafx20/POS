export const PBKDF2_ITERATIONS = 100_000;
export const PBKDF2_STAGES = 4;

const toHex = (bytes) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const fromHex = (value) =>
  Uint8Array.from(value.match(/.{2}/g) ?? [], (part) => Number.parseInt(part, 16));

export function createPasswordSalt() {
  const salt = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `pbkdf2_sha256_chain$${PBKDF2_STAGES}$${salt}`;
}

export async function derivePassword(password, storedSalt) {
  const parts = String(storedSalt).split("$");
  const chained = parts.length === 3 && parts[0] === "pbkdf2_sha256_chain" &&
    Number(parts[1]) === PBKDF2_STAGES && /^[\da-f]{32}$/i.test(parts[2]);
  const legacy = parts.length === 1 && /^[\da-f]{32}$/i.test(parts[0]);
  if (!chained && !legacy) throw new Error("El formato del salt de contraseña no es válido.");

  const salt = fromHex(chained ? parts[2] : parts[0]);
  let input = new TextEncoder().encode(password);
  for (let stage = 0; stage < (chained ? PBKDF2_STAGES : 1); stage += 1) {
    const stageSalt = chained ? new Uint8Array([...salt, stage]) : salt;
    const key = await crypto.subtle.importKey("raw", input, "PBKDF2", false, ["deriveBits"]);
    input = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt: stageSalt, iterations: PBKDF2_ITERATIONS },
      key,
      256,
    ));
  }
  return toHex(input);
}

export function equalHex(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}
