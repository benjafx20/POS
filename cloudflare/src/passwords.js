const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_STAGES = 4;

const encodeBase64 = (bytes) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
const decodeBase64 = (value) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));

async function deriveStages(passwordBytes, salt, stages, iterations, separateStages) {
  let input = passwordBytes;
  for (let stage = 0; stage < stages; stage += 1) {
    const stageSalt = separateStages ? new Uint8Array([...salt, stage]) : salt;
    const key = await crypto.subtle.importKey("raw", input, "PBKDF2", false, ["deriveBits"]);
    input = new Uint8Array(await crypto.subtle.deriveBits({
      name: "PBKDF2",
      hash: "SHA-256",
      salt: stageSalt,
      iterations,
    }, key, 256));
  }
  return input;
}

export async function makePasswordHash(password) {
  if (typeof password !== "string" || password.length < 8 || password.length > 1024) {
    throw new Error("La contraseña debe tener entre 8 y 1024 caracteres.");
  }
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password)) {
    throw new Error("La contraseña debe incluir mayúscula, minúscula, número y símbolo.");
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const derived = await deriveStages(new TextEncoder().encode(password), salt, PBKDF2_STAGES, PBKDF2_ITERATIONS, true);
  return `pbkdf2_sha256_chain$${PBKDF2_STAGES}$${PBKDF2_ITERATIONS}$${encodeBase64(salt)}$${encodeBase64(derived)}`;
}

export async function passwordMatches(password, encoded) {
  try {
    const parts = String(encoded).split("$");
    let salt;
    let expected;
    let stages;
    let iterations;
    let separateStages;
    if (parts[0] === "pbkdf2_sha256_chain" && parts.length === 5) {
      stages = Number(parts[1]);
      iterations = Number(parts[2]);
      salt = decodeBase64(parts[3]);
      expected = decodeBase64(parts[4]);
      separateStages = true;
      if (stages !== PBKDF2_STAGES || iterations !== PBKDF2_ITERATIONS) return false;
    } else if (parts[0] === "pbkdf2_sha256" && parts.length === 4) {
      iterations = Number(parts[1]);
      salt = decodeBase64(parts[2]);
      expected = decodeBase64(parts[3]);
      stages = 1;
      separateStages = false;
      if (!Number.isInteger(iterations) || iterations < 1 || iterations > PBKDF2_ITERATIONS) return false;
    } else {
      return false;
    }

    const actual = await deriveStages(new TextEncoder().encode(String(password)), salt, stages, iterations, separateStages);
    return actual.length === expected.length && actual.reduce((difference, byte, index) => difference | (byte ^ expected[index]), 0) === 0;
  } catch {
    return false;
  }
}
