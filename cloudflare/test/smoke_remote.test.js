import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import worker from '../src/index.js';
import { crearD1, sembrar } from './helpers/d1.js';
import { servir } from './helpers/http_bridge.js';

const correr = promisify(execFile);
const SCRIPT = new URL('../scripts/smoke-remote.mjs', import.meta.url).pathname;
const index = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const entorno = (extra = {}) => { const d = crearD1(); sembrar(d.db); return { ...d.env, ASSETS: { fetch: async () => new Response(index, { headers: { 'content-type': 'text/html' } }) }, ...extra }; };

test('el script de comprobación pasa contra el Worker del analizador servido por HTTP', async () => {
  const { server, url } = await servir(worker, entorno({ POS_INTEGRATION_TOKEN: 'token-pos' }));
  try {
    const { stdout } = await correr(process.execPath, [SCRIPT, url]);
    assert.match(stdout, /Todo correcto\./);
    assert.doesNotMatch(stdout, /FALLA/);
  } finally { server.close(); }
});

test('el script avisa cuando falta el secreto de integración del POS', async () => {
  const { server, url } = await servir(worker, entorno());
  try {
    await assert.rejects(correr(process.execPath, [SCRIPT, url]), (error) => { assert.equal(error.code, 1); assert.match(error.stdout, /FALLA\s+API de integración.*POS_INTEGRATION_TOKEN/); return true; });
  } finally { server.close(); }
});
