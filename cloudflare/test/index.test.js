import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { detectImageType, parseListLine, normalizeText } from '../src/utils.js';
import worker from '../src/index.js';
import { parseCatalogCsv, buildCatalogSql } from '../scripts/import-catalog.mjs';
import { makePasswordHash } from '../scripts/provision-user.mjs';
import { passwordMatches } from '../src/passwords.js';
import { __adminTest, handleAdminRoute } from '../src/admin.js';

const execFileAsync = promisify(execFile);
const provisionUserScript = new URL('../scripts/provision-user.mjs', import.meta.url).pathname;

test('accepts only supported image signatures', () => {
  assert.equal(detectImageType(Uint8Array.from([0xff, 0xd8, 0xff, 0]), 'image/jpeg'), 'image/jpeg');
  assert.equal(detectImageType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), 'image/png'), 'image/png');
  assert.equal(detectImageType(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), 'image/webp'), 'image/webp');
  assert.equal(detectImageType(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), 'image/jpeg'), null);
});

test('parses quantities and normalizes item descriptions for matching', () => {
  assert.deepEqual(parseListLine('3 cuadernos universitarios 100 hojas'), {
    cantidad: 3, descripcion: 'cuadernos universitarios 100 hojas',
  });
  assert.deepEqual(parseListLine('lápiz grafito'), { cantidad: 1, descripcion: 'lápiz grafito' });
  assert.equal(normalizeText('  LÁPIZ   Grafito '), 'lapiz grafito');
});

test('CSRF endpoint preserves the frontend response and sets its cookie', async () => {
  const response = await worker.fetch(new Request('https://analyzer.example/api/auth/csrf/'), {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { detalle: 'ok' });
  assert.match(response.headers.get('set-cookie') || '', /csrftoken=[a-f0-9]+/);
});

test('serves the analyzer interface and static assets through the Worker asset binding', async () => {
  const requested = [];
  const response = await worker.fetch(new Request('https://analyzer.example/'), {
    ASSETS: {
      fetch: async (request) => {
        requested.push(new URL(request.url).pathname);
        return new Response('analyzer-ui', { status: 200 });
      },
    },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'analyzer-ui');
  assert.deepEqual(requested, ['/']);
});

test('analyzer admin endpoints require the administrator role and create auditable catalog records', async () => {
  const statements = [];
  const db = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values = args; statements.push({ sql, values }); return statement; },
        first: async () => sql.includes('INSERT INTO articulo') ? { id: 8 } : null,
        run: async () => ({ success: true }),
      };
      return statement;
    },
  };
  const forbidden = await handleAdminRoute(
    new Request('https://analyzer.example/api/admin/catalog/articles'),
    { DB: db },
    { id: 4, username: 'cashier', role: 'Cajero' },
  );
  assert.equal(forbidden.status, 403);

  const created = await handleAdminRoute(
    new Request('https://analyzer.example/api/admin/catalog/articles', {
      method: 'POST',
      body: JSON.stringify({ nombre: 'Cuaderno universitario' }),
    }),
    { DB: db },
    { id: 1, username: 'admin', role: 'Administrador' },
  );
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { id: 8, nombre: 'Cuaderno universitario' });
  assert.equal(statements.at(-1).sql.includes('INSERT INTO audit_events'), true);

  const hash = await __adminTest.passwordHash('UnaClaveLarga9!Privada');
  assert.match(hash, /^pbkdf2_sha256_chain\$4\$100000\$/);
  assert.throws(() => __adminTest.integer(-1, 'El stock'), /entero entre/);
});

test('catalog import accepts analyzer CSV headers and preserves quoted values and explicit stock', () => {
  const records = parseCatalogCsv('\uFEFFsku,nombre,artículo,gama,precio,stock,marca,código de barras,categoría\n' +
    'CUA-1,"Cuaderno, 100 hojas",Cuadernos,ECONOMICA,1500,7,Marca,123456,Útiles\n');
  assert.equal(records.length, 1);
  assert.equal(records[0].nombre, 'Cuaderno, 100 hojas');
  assert.equal(records[0].stock, 7);
  const sql = buildCatalogSql(records);
  assert.match(sql, /json_extract\(j\.value, '\$\.stock'\)/);
  assert.match(sql, /"stock":7/);
  assert.doesNotMatch(sql, /INSERT OR IGNORE INTO producto/i);
});

test('catalog provisioning rejects missing/blank stock and duplicate SKUs', () => {
  assert.throws(() => parseCatalogCsv('sku,nombre,articulo,gama,precio\nA,N,A,G,10\n'), /stock/i);
  assert.throws(() => parseCatalogCsv('sku,nombre,articulo,gama,precio,stock\nA,N,A,G,10,\n'), /stock/i);
  assert.throws(() => parseCatalogCsv('sku,nombre,articulo,gama,precio,stock\nA,N,A,G,10,1\na,N2,A,G,12,2\n'), /duplicado/i);
});

test('CLI user password hashes use the Worker-supported chained PBKDF2 format', async () => {
  const hash = await makePasswordHash('UnaClaveLarga9!Privada');
  assert.match(hash, /^pbkdf2_sha256_chain\$4\$100000\$/);
  assert.equal(await passwordMatches('UnaClaveLarga9!Privada', hash), true);
  assert.equal(await passwordMatches('Otra clave larga y privada', hash), false);
  assert.equal(await passwordMatches('Abcd123!', await makePasswordHash('Abcd123!')), true);
  await assert.rejects(makePasswordHash('Corta7!'), /8 caracteres/);
  await assert.rejects(makePasswordHash('sinmayuscula123!'), /mayúscula.*símbolo/);
});

test('user provisioning accepts remote flags and rejects the analyzer cashier role', async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [
      provisionUserScript, '--database', 'libreria-analizador', '--remote',
      '--username', 'vendedor1', '--role', 'Vendedor',
    ]),
    (error) => {
      assert.match(error.stderr, /Se requiere una terminal interactiva/);
      assert.doesNotMatch(error.stderr, /Uso:/);
      return true;
    },
  );
  await assert.rejects(
    execFileAsync(process.execPath, [
      provisionUserScript, '--database', 'libreria-analizador', '--remote',
      '--username', 'cajero1', '--role', 'Cajero',
    ]),
    (error) => {
      assert.match(error.stderr, /Rol inválido/);
      return true;
    },
  );
});

