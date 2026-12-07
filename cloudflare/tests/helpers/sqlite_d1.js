// SQLite real (node:sqlite) con las migraciones del POS aplicadas, para probar datos de ejemplo y consultas.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);

export function crearBaseConMigraciones() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  for (const archivo of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) db.exec(fs.readFileSync(new URL(archivo, MIGRATIONS), "utf8"));
  return db;
}
