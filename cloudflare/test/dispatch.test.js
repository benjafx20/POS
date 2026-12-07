import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

function environmentWithSession(role) {
  const db = {
    prepare(sql) {
      const statement = {
        bind() { return statement; },
        first: async () => (sql.includes('FROM sessions') && role ? { token_hash: 'h', csrf_token: 'csrf', id: 1, username: 'usuario', role } : null),
        all: async () => ({ results: [] }),
        run: async () => ({ success: true }),
      };
      return statement;
    },
  };
  return { DB: db };
}
const get = (path, env, withCookie = true) => worker.fetch(new Request(`https://analyzer.example${path}`, {
  headers: withCookie ? { cookie: 'sessionid=abc123; csrftoken=csrf' } : {},
}), env);

test('the administration API is reachable through the Worker and enforces the administrator role', async () => {
  assert.equal((await get('/api/admin/catalog/articles', environmentWithSession(null), false)).status, 401);
  assert.equal((await get('/api/admin/catalog/articles', environmentWithSession('Cajero'))).status, 403);
  assert.equal((await get('/api/admin/catalog/articles', environmentWithSession('Vendedor'))).status, 403);
  const admin = await get('/api/admin/catalog/articles', environmentWithSession('Administrador'));
  assert.equal(admin.status, 200);
});

test('order endpoints are for the seller only (no cashier role) and unknown routes stay 404', async () => {
  assert.equal((await get('/api/ordenes/T-0001/', environmentWithSession('Cajero'))).status, 403);
  assert.equal((await get('/api/ordenes/T-0001/', environmentWithSession(null), false)).status, 401);
  assert.equal((await get('/api/ordenes/T-0001/', environmentWithSession('Vendedor'))).status, 404, 'un ticket ajeno o inexistente es 404');
  assert.equal((await get('/api/no-existe/', environmentWithSession('Administrador'))).status, 404);
});

test('requests without cookies or with malformed cookies get 401/403, never a 500', async () => {
  const env = environmentWithSession(null);
  assert.equal((await get('/api/auth/yo/', env, false)).status, 401);
  const login = await worker.fetch(new Request('https://analyzer.example/api/auth/entrar/', { method: 'POST', body: '{}' }), env);
  assert.equal(login.status, 403, 'sin cookie CSRF se rechaza con 403');
  const malformed = await worker.fetch(new Request('https://analyzer.example/api/auth/yo/', { headers: { cookie: 'sessionid=%E0%A4%A; ; =; csrftoken' } }), env);
  assert.equal(malformed.status, 401);
});
