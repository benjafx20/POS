import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import worker from '../src/index.js';

const SESSION_TOKEN = 'fixture-session';
const SESSION_CSRF = 'fixture-csrf';
const POS_TOKEN = 'fixture-pos-secret';
const HASHED_SESSION = createHash('sha256').update(SESSION_TOKEN).digest('hex');
const iso = '2026-01-02T03:04:05.000Z';

class FixtureD1 {
  constructor({ ticket = 'T-0042', state = 'PENDIENTE', saleId = '', stock = 9 } = {}) {
    this.product = {
      id: 7, sku: 'SKU-007', codigo_barras: '7800000000070',
      nombre: 'Cuaderno', precio: 1250, stock,
    };
    this.order = {
      id: 42, numero_ticket: ticket, estado: state, pos_venta_id: saleId,
      total: 2500, creada_en: iso, lista_id: null, gama_id: 1, vendedor_id: 3,
    };
    this.items = [{ productId: 7, quantity: 2, price: 1250 }];
  }

  prepare(sql) {
    return new FixtureStatement(this, sql);
  }

  async batch(statements) {
    const results = [];
    for (const statement of statements) results.push(await statement.run());
    return results;
  }

  async first(sql, values) {
    const normalized = sql.replace(/\s+/g, ' ').trim().toUpperCase();
    if (normalized.includes('FROM SESSIONS S JOIN USERS U')) {
      if (values[0] !== HASHED_SESSION) return null;
      return {
        token_hash: HASHED_SESSION, csrf_token: SESSION_CSRF,
        id: 3, username: 'seller', role: 'Vendedor',
      };
    }
    if (normalized.startsWith('SELECT ID FROM GAMA')) return values[0] === 1 ? { id: 1 } : null;
    if (normalized.startsWith('SELECT ID, PRECIO FROM PRODUCTO')) {
      return values[0] === this.product.id ? { id: this.product.id, precio: this.product.precio } : null;
    }
    if (normalized.startsWith('SELECT ID, NUMERO_TICKET, ESTADO, TOTAL, CREADA_EN FROM ORDENES')) {
      return values[0] === this.order.numero_ticket ? { ...this.order } : null;
    }
    if (normalized.startsWith('SELECT ID, NUMERO_TICKET, ESTADO, POS_VENTA_ID FROM ORDENES')) {
      return values[0] === this.order.numero_ticket ? { ...this.order } : null;
    }
    if (normalized.startsWith('SELECT ESTADO, POS_VENTA_ID FROM ORDENES')) {
      return values[0] === this.order.numero_ticket
        ? { estado: this.order.estado, pos_venta_id: this.order.pos_venta_id }
        : null;
    }
    throw new Error(`Unexpected fixture first(): ${normalized}`);
  }

  async all(sql, values) {
    const normalized = sql.replace(/\s+/g, ' ').trim().toUpperCase();
    if (normalized.includes('FROM DETALLE_ORDEN D JOIN PRODUCTO P')) {
      if (values[0] !== this.order.id) return { results: [] };
      return {
        results: this.items.map((item) => ({
          sku: this.product.sku,
          codigo_barras: this.product.codigo_barras,
          nombre: this.product.nombre,
          cantidad: item.quantity,
          precio_unitario: item.price,
        })),
      };
    }
    throw new Error(`Unexpected fixture all(): ${normalized}`);
  }

  async run(sql, values) {
    const normalized = sql.replace(/\s+/g, ' ').trim().toUpperCase();
    if (normalized.startsWith('INSERT INTO ORDENES(')) {
      this.order = {
        id: 43, numero_ticket: values[0], estado: 'PENDIENTE', pos_venta_id: '',
        total: values[4], creada_en: values[5], lista_id: values[1],
        gama_id: values[2], vendedor_id: values[3],
      };
      this.items = [];
      return { meta: { changes: 1 } };
    }
    if (normalized.startsWith('INSERT INTO DETALLE_ORDEN(')) {
      if (values[3] !== this.order.numero_ticket) throw new Error('Ticket lookup failed in fixture');
      this.items.push({ productId: values[0], quantity: values[1], price: values[2] });
      return { meta: { changes: 1 } };
    }
    if (normalized.startsWith('UPDATE ORDENES SET ESTADO = \'PAGADA\', POS_VENTA_ID = ?')) {
      if (values[2] !== this.order.numero_ticket || this.order.estado !== 'PENDIENTE') {
        return { meta: { changes: 0 } };
      }
      this.order.estado = 'PAGADA';
      this.order.pos_venta_id = values[0];
      return { meta: { changes: 1 } };
    }
    throw new Error(`Unexpected fixture run(): ${normalized}`);
  }
}

class FixtureStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  first() { return this.db.first(this.sql, this.values); }
  all() { return this.db.all(this.sql, this.values); }
  run() { return this.db.run(this.sql, this.values); }
}

function sessionRequest(path, body) {
  return new Request(`https://analyzer.example${path}`, {
    method: 'POST',
    headers: {
      cookie: `sessionid=${SESSION_TOKEN}; csrftoken=${SESSION_CSRF}`,
      'x-csrftoken': SESSION_CSRF,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

// La creación del ticket (antes POST /api/ordenes/, con selección de gama) se eliminó: la gama ya no se
// clasifica, y el ticket real se crea con generarTicket()/boletaDe() (ver test/listas.test.js y test/routes.test.js).

test('POS GET requires bearer auth and returns the pending SKU/barcode/quantity contract only', async () => {
  const DB = new FixtureD1({ stock: 9 });
  const path = `/api/integracion/ordenes/${DB.order.numero_ticket}/`;
  const missingAuth = await worker.fetch(new Request(`https://analyzer.example${path}`), {
    DB, POS_INTEGRATION_TOKEN: POS_TOKEN,
  });
  assert.equal(missingAuth.status, 401);

  const response = await worker.fetch(new Request(`https://analyzer.example${path}`, {
    headers: { authorization: `Bearer ${POS_TOKEN}` },
  }), { DB, POS_INTEGRATION_TOKEN: POS_TOKEN });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.deepEqual(Object.keys(payload).sort(), [
    'creada_en', 'estado', 'items', 'numero_ticket', 'total_cotizado',
  ]);
  assert.deepEqual(payload.items, [{
    sku: 'SKU-007', codigo_barras: '7800000000070', nombre: 'Cuaderno',
    cantidad: 2, precio_cotizado: 1250,
  }]);

  DB.order.estado = 'PAGADA';
  const paidTicket = await worker.fetch(new Request(`https://analyzer.example${path}`, {
    headers: { authorization: `Bearer ${POS_TOKEN}` },
  }), { DB, POS_INTEGRATION_TOKEN: POS_TOKEN });
  assert.equal(paidTicket.status, 409);
  assert.deepEqual(await paidTicket.json(), { detalle: 'El ticket está pagada.' });
});

test('POS mark-sold requires bearer auth, is idempotent for one sale ID, rejects another, and leaves stock alone', async () => {
  const DB = new FixtureD1({ stock: 9 });
  const path = `/api/integracion/ordenes/${DB.order.numero_ticket}/vendida/`;
  const request = (saleId, authorization = `Bearer ${POS_TOKEN}`) => new Request(`https://analyzer.example${path}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ venta_id: saleId }),
  });

  const unauthorized = await worker.fetch(request(100, ''), { DB, POS_INTEGRATION_TOKEN: POS_TOKEN });
  assert.equal(unauthorized.status, 401);

  const sold = await worker.fetch(request(100), { DB, POS_INTEGRATION_TOKEN: POS_TOKEN });
  assert.equal(sold.status, 200);
  assert.deepEqual(await sold.json(), {
    numero_ticket: DB.order.numero_ticket, estado: 'PAGADA', venta_id: '100',
  });
  const retry = await worker.fetch(request(100), { DB, POS_INTEGRATION_TOKEN: POS_TOKEN });
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), {
    numero_ticket: DB.order.numero_ticket, estado: 'PAGADA', venta_id: '100',
  });
  const otherSale = await worker.fetch(request(101), { DB, POS_INTEGRATION_TOKEN: POS_TOKEN });
  assert.equal(otherSale.status, 409);
  assert.deepEqual(await otherSale.json(), { detalle: 'El ticket ya fue utilizado.' });
  assert.equal(DB.order.pos_venta_id, '100');
  assert.equal(DB.product.stock, 9);
});
