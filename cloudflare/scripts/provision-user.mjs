#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { spawnSync } from "node:child_process";
import { createPasswordSalt, derivePassword } from "../src/passwords.js";

const args = process.argv.slice(2);
const remote = args.includes("--remote");
const local = args.includes("--local");
const positional = args.filter((arg) => arg !== "--remote" && arg !== "--local");
const [username, displayName, role] = positional;

if (remote === local || !/^[a-zA-Z0-9._-]{3,64}$/.test(username ?? "") ||
    !displayName?.trim() || displayName.length > 120 || !["admin", "cashier"].includes(role)) {
  console.error("Uso: node scripts/provision-user.mjs <usuario> <nombre> <admin|cashier> (--remote|--local)");
  process.exit(2);
}
if (!process.stdin.isTTY || !process.stdin.setRawMode) {
  console.error("Ejecuta este comando en una terminal interactiva para capturar la contraseña sin mostrarla.");
  process.exit(2);
}

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    let value = "";
    const decoder = new StringDecoder("utf8");
    process.stdout.write(prompt);
    input.setRawMode(true);
    input.resume();
    const onData = (chunk) => {
      for (const character of decoder.write(chunk)) {
        if (character === "\u0003") {
          cleanup();
          reject(new Error("Cancelado."));
          return;
        }
        if (character === "\r" || character === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (character === "\u007f" || character === "\b") value = Array.from(value).slice(0, -1).join("");
        else if (character >= " ") value += character;
      }
    };
    const cleanup = () => {
      input.off("data", onData);
      input.setRawMode(false);
    };
    input.on("data", onData);
  });
}

try {
  const password = await readHidden("Contraseña (mínimo 8; mayúscula, minúscula, número y símbolo): ");
  const confirmation = await readHidden("Repite la contraseña: ");
  if (password.length < 8 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) ||
      !/[0-9]/.test(password) || !/[^A-Za-z0-9]/.test(password) || password !== confirmation) {
    throw new Error("Las contraseñas deben coincidir, tener 8 caracteres e incluir mayúscula, minúscula, número y símbolo.");
  }
  const salt = createPasswordSalt();
  const hash = await derivePassword(password, salt);
  const quote = (value) => `'${value.replaceAll("'", "''")}'`;
  const sql = `INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) VALUES (${quote(randomUUID())}, ${quote(username)}, ${quote(displayName.trim())}, ${quote(role)}, ${quote(salt)}, ${quote(hash)}) ON CONFLICT(username) DO NOTHING;`;
  const target = remote ? "--remote" : "--local";
  const result = spawnSync("npx", ["wrangler", "d1", "execute", "punto-aparte-pos", target, "--command", sql], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  process.stdin.pause();
}
