// D1 de pruebas sobre SQLite real (node:sqlite): aplica las migraciones del proyecto y expone prepare/bind/first/all/run/batch.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const MIGRATIONS = new URL('../../migrations/', import.meta.url);
const limpio = (valores) => valores.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));

export function crearD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const archivo of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) db.exec(fs.readFileSync(new URL(archivo, MIGRATIONS), 'utf8'));
  const prepare = (sql) => {
    let valores = [];
    const sentencia = {
      bind(...v) { valores = limpio(v); return sentencia; },
      async first() { return db.prepare(sql).get(...valores) ?? null; },
      async all() { return { results: db.prepare(sql).all(...valores) }; },
      async run() { const r = db.prepare(sql).run(...valores); return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; },
    };
    return sentencia;
  };
  const batch = async (sentencias) => {   // como D1: todo o nada
    db.exec('BEGIN');
    try { const salida = []; for (const s of sentencias) salida.push(await s.run()); db.exec('COMMIT'); return salida; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return { db, env: { DB: { prepare, batch } } };
}

export const sha256 = (valor) => createHash('sha256').update(valor).digest('hex');

/** Catálogo y usuarios de ejemplo: dos vendedores con sesión (tok1, tok2) y un administrador. */
export function sembrar(db) {
  const futuro = new Date(Date.now() + 86_400_000).toISOString();
  db.exec(`
    INSERT INTO users(id, username, password_hash, role) VALUES (1,'vendedor1','x','Vendedor'),(2,'vendedor2','x','Vendedor'),(3,'admin','x','Administrador'),(4,'caja','x','Cajero');
    DELETE FROM gama;   -- reemplaza la fila única que siembra la migración 0004 por los ids fijos que usa este fixture
    INSERT INTO gama(id, nombre) VALUES (1,'ECONOMICA'),(2,'PREMIUM');
    INSERT INTO articulo(id, nombre) VALUES (1,'Cuaderno universitario'),(2,'Lápiz grafito HB'),(3,'Regla 30 cm'),(4,'Adhesivo en barra'),(5,'Lápiz pasta');
    INSERT INTO producto(id, sku, nombre, articulo_id, gama_id, precio, stock, codigo_barras) VALUES
      (1,'CU-001','Cuaderno universitario económico',1,1,1900,100,'780100000001'),
      (2,'CU-014','Cuaderno universitario premium',1,2,2600,100,''),
      (3,'LG-001','Lápiz grafito económico',2,1,100,500,''),
      (4,'LG-010','Lápiz grafito premium',2,2,250,500,''),
      (5,'RG-001','Regla 30 cm',3,1,1200,50,''),
      (6,'AD-001','Adhesivo en barra',4,1,700,200,''),
      (7,'LP-1','LAPIZ PASTA AZUL BIC',5,1,350,10,'7801234500011'),
      (8,'LP-2','LAPIZ PASTA ROJO BIC',5,1,350,10,''),
      (9,'LP-3','LAPIZ GRAFITO AZUL',5,1,200,10,'7801234500035'),
      (10,'LP-4','BOLIGRAFO AZUL',5,1,300,10,''),
      (11,'MU-1','MU' || char(132) || 'ECA PLASTICA',5,1,5000,3,'');
  `);
  for (const [token, user] of [['tok1', 1], ['tok2', 2], ['tok3', 3], ['tok4', 4]]) {
    db.prepare('INSERT INTO sessions(token_hash, user_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)').run(sha256(token), user, 'csrf', futuro);
  }
}
