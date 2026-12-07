import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { analizarLinea, normalizar, reparar, similitud, emparejar, pyRound2, ratio } from '../src/texto.js';

// Los valores esperados los generó el propio texto.py del analizador Django vigente (difflib.SequenceMatcher incluido).
const gold = JSON.parse(fs.readFileSync(new URL('./fixtures/texto_golden.json', import.meta.url), 'utf8'));

test('la tabla Mac Roman usada coincide con la de Python', () => {
  const bytes = Array.from({ length: 32 }, (_, i) => String.fromCharCode(0x80 + i)).join('');
  assert.equal(reparar(bytes), gold.mac);
});

test('analizarLinea igual que analizar_linea', () => {
  for (const [linea, esperado] of gold.analizar) assert.deepEqual(analizarLinea(linea), esperado, JSON.stringify(linea));
});

test('normalizar igual que normalizar de Python', () => {
  for (const [texto, esperado] of gold.normalizar) assert.equal(normalizar(texto), esperado, JSON.stringify(texto));
});

test('reparar igual que reparar de Python', () => {
  for (const [texto, esperado] of gold.reparar) assert.equal(reparar(texto), esperado, JSON.stringify(texto));
});

test('similitud igual que Python en 150 pares (incluye SequenceMatcher)', () => {
  for (const [a, b, esperado] of gold.similitud) assert.ok(Math.abs(similitud(a, b) - esperado) < 1e-12, `${a} | ${b}: ${similitud(a, b)} vs ${esperado}`);
});

test('emparejar igual que Python con el catálogo real de artículos', () => {
  const articulos = gold.articulos.map((nombre, i) => [i, nombre]);
  for (const [linea, id, estado, confianza] of gold.emparejar) {
    const analizada = analizarLinea(linea);
    const [gid, gestado, gconf] = emparejar(analizada ? analizada[1] : linea, articulos, {});
    assert.deepEqual([gid, gestado, gconf], [id, estado, confianza], linea);
  }
});

test('los sinónimos aprobados tienen prioridad y el redondeo es el de Python', () => {
  const articulos = gold.articulos.map((nombre, i) => [i, nombre]);
  // Python recibió la clave sin normalizar ('pegam barra'), que no coincide con la normalizada: por eso hace el emparejamiento difuso.
  assert.deepEqual(emparejar('pegam barra', articulos, { 'pegam barra': 5 }), gold.sinonimo_ok);
  assert.deepEqual(emparejar('pegam barra', articulos, { 'pegamento barra': 5 }), [5, 'RECONOCIDO', 1.0]);
  assert.equal(pyRound2(0.625), 0.62);   // empate al par, como round() de Python
  assert.equal(pyRound2(0.875), 0.88);
  assert.equal(pyRound2(0.285), 0.28);
  assert.equal(pyRound2(2.675), 2.67);
  assert.equal(ratio('abc', 'abc'), 1);
  assert.equal(ratio('', ''), 1);
});
