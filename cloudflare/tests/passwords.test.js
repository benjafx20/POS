import test from "node:test";
import assert from "node:assert/strict";
import { createPasswordSalt, derivePassword, equalHex, PBKDF2_ITERATIONS, PBKDF2_STAGES } from "../src/passwords.js";

test("password derivation chains the maximum supported PBKDF2 iterations for Workers", async () => {
  const password = "Una contraseña larga de prueba";
  const salt = createPasswordSalt();
  assert.match(salt, /^pbkdf2_sha256_chain\$4\$/);
  assert.equal(PBKDF2_ITERATIONS, 100_000);
  assert.equal(PBKDF2_STAGES, 4);

  const hash = await derivePassword(password, salt);
  assert.equal(hash.length, 64);
  assert.equal(equalHex(hash, await derivePassword(password, salt)), true);
  assert.equal(equalHex(hash, await derivePassword("Otra contraseña de prueba", salt)), false);
});
