import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { crearD1 } from './helpers/d1.js';
import { sembrarListasEscolares, listasGuardadas } from '../src/listas.js';
import { LISTAS_ESCOLARES } from '../src/listas_semilla.js';

const SEED = new URL('../seed/demo_catalogo_stock_simulado.sql', import.meta.url);
const conVendedor = () => {
  const { db, env } = crearD1();
  db.exec("INSERT INTO users(id, username, password_hash, role) VALUES (7, 'vendedor', 'x', 'Vendedor')");
  return { db, env };
};
const totalLineas = LISTAS_ESCOLARES.reduce((suma, l) => suma + l.lineas.length, 0);

test('con el catálogo vacío no precarga nada (lo reintenta después)', async () => {
  const { db, env } = conVendedor();
  assert.equal(await sembrarListasEscolares(env, 7), 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM listas').get().n, 0);
});

test('precarga las 28 listas escolares en Listas guardadas, una sola vez', async () => {
  const { db, env } = conVendedor();
  db.exec(fs.readFileSync(SEED, 'utf8'));
  assert.equal(await sembrarListasEscolares(env, 7), 28);
  assert.equal(await sembrarListasEscolares(env, 7), 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM listas WHERE guardada = 1').get().n, 28);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM detalle_lista').get().n, totalLineas);
  const reconocidas = db.prepare("SELECT COUNT(*) n FROM detalle_lista WHERE estado = 'RECONOCIDO' AND producto_id IS NOT NULL").get().n;
  assert.ok(reconocidas > totalLineas * 0.7, `reconocidas: ${reconocidas}`);
  const medio = await listasGuardadas(env, 'Rastras Medio');
  assert.deepEqual(medio.map((l) => l.curso).sort(), ['1° Medio', '2° Medio', '3° Medio', '4° Medio']);
  assert.ok(medio.every((l) => l.colegio === 'Colegio Las Rastras' && l.anio_escolar === 2026 && l.lineas > 0));
});
