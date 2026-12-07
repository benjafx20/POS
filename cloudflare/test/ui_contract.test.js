import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import worker from '../src/index.js';
import { crearD1, sembrar } from './helpers/d1.js';

const APP = new URL('../public/static/app/app.js', import.meta.url);
const codigo = fs.readFileSync(APP, 'utf8');
const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../public/static/app/app.css', import.meta.url), 'utf8');

test('la página carga React, ReactDOM y htm antes de la aplicación', () => {
  assert.doesNotMatch(html, /test-mode-banner|Modo de prueba/i);
  const react = html.indexOf('react/18.3.1/umd/react.production.min.js');
  const reactDom = html.indexOf('react-dom/18.3.1/umd/react-dom.production.min.js');
  const htm = html.indexOf('htm@3.1.1/dist/htm.umd.js');
  const app = html.indexOf('/static/app/app.js');
  assert.ok(react >= 0 && reactDom > react && htm > reactDom && app > htm);
  for (const script of ['react.production.min.js', 'react-dom.production.min.js', 'htm.umd.js']) {
    const tag = html.match(new RegExp(`<script[^>]+${script.replace('.', '\\.')}[^>]*>`))?.[0] ?? '';
    assert.match(tag, /integrity="sha384-[A-Za-z0-9+/=]+"/);
    assert.match(tag, /crossorigin="anonymous"/);
  }
  assert.match(html, /Content-Security-Policy/);
});

test('el Worker emite cabeceras CSP y de protección para las respuestas', async () => {
  const response = await worker.fetch(new Request('https://a.test/'), {
    ASSETS: { fetch: async () => new Response('<!doctype html>') },
  });
  assert.match(response.headers.get('content-security-policy') ?? '', /script-src 'self' https:\/\/cdnjs\.cloudflare\.com https:\/\/cdn\.jsdelivr\.net/);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
});

test('la interfaz se carga sin excepciones y expone el panel del vendedor y el de administración', () => {
  const elemento = new Proxy(function () {}, { get: () => () => elemento, apply: () => elemento });
  let raiz;
  const contexto = {
    console, setTimeout, clearTimeout, URL, Intl, Map, Set, Promise, JSON, Number, String, Array, Object, Date, Math, Error, FormData: class {}, AbortSignal,
    document: { getElementById: () => elemento, querySelector: () => elemento, querySelectorAll: () => [], createElement: () => elemento, head: { appendChild() {} }, cookie: '' },
    window: { addEventListener() {} }, navigator: {}, location: {}, sessionStorage: {}, localStorage: {}, fetch: async () => ({ ok: true, json: async () => ({}) }),
    React: { createElement: (...a) => a, useState: (v) => [v, () => {}], useEffect() {}, useRef: () => ({ current: null }) },
    ReactDOM: { createRoot: () => ({ render: (x) => { raiz = x; } }) },
    htm: { bind: () => (s, ...v) => ({ s, v }) },
  };
  vm.createContext(contexto);
  vm.runInContext(codigo, contexto);
  assert.ok(raiz, 'la aplicación se montó');
  for (const nombre of ['Vendedor', 'Administrador', 'Escanear', 'ListasGuardadas', 'Buscador', 'Revision', 'Boleta', 'ScannerCodigo', 'AsociarCodigo']) {
    assert.equal(typeof vm.runInContext(`typeof ${nombre}`, contexto), 'string');
    assert.equal(vm.runInContext(`typeof ${nombre}`, contexto), 'function', nombre);
  }
  assert.ok(!/Cajero|Cobrar ticket|\/pagar\//.test(codigo), 'la interfaz ya no tiene rol Cajero ni cobro');
});

test('el analizador conserva el encabezado azul marino y presenta una boleta compacta y adaptable', () => {
  assert.match(css, /\.cab \{[^}]*color:#fff;[^}]*background:var\(--azul\)/);
  assert.match(css, /\.boleta \{[^}]*width:min\(100%, 460px\)[^}]*max-width:460px/);
  assert.match(css, /\.b-tabla \{[^}]*table-layout:fixed/);
});

test('la revisión actualiza el contenido antes de esperar el guardado y no avanza si falla', () => {
  assert.match(codigo, /listaOptimista\.current = provisional/);
  assert.match(codigo, /listaConfirmada\.current = actualizada/);
  assert.match(codigo, /await colaEdicion\.current/);
  assert.match(codigo, /if \(!edicionFallida\.current\) onContinuar\(\)/);
});

test('todas las rutas /api/ que usa la interfaz existen en el Worker (la interfaz y la API no se desfasan)', async () => {
  const d = crearD1(); sembrar(d.db);
  const rutas = new Set();
  for (const m of codigo.matchAll(/[`'"](\/api\/[^`'"\s?]*)/g)) rutas.add(m[1].replace(/\$\{[^}]*\}/g, '1').replace(/\/?$/, '/'));
  assert.ok(rutas.size >= 12, `se detectaron ${rutas.size} rutas`);
  for (const ruta of [...rutas].filter((r) => !r.startsWith('/api/auth/'))) {
    const sesion = ruta.startsWith('/api/admin/') ? 'tok3' : 'tok1';
    const resultados = [];
    for (const method of ['GET', 'POST']) {
      const r = await worker.fetch(new Request(`https://a.test${ruta}`, {
        method, headers: { cookie: `sessionid=${sesion}; csrftoken=csrf`, 'x-csrftoken': 'csrf', 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined,
      }), d.env);
      resultados.push((await r.json().catch(() => ({}))).detalle);
    }
    assert.ok(resultados.some((detalle) => detalle !== 'No encontrado'), `la interfaz usa ${ruta} pero el Worker no la tiene`);
  }
});
