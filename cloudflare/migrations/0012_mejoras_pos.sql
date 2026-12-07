-- Mejoras del POS (2026-12-07): clientes, apertura y arqueo de caja, devoluciones parciales y fotos de producto.
-- Solo agrega tablas y columnas nuevas: las ventas, productos y cierres existentes no cambian.

-- 4. Clientes
CREATE TABLE customers (
    id TEXT PRIMARY KEY,
    rut TEXT UNIQUE,
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 200),
    email TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    business_name TEXT NOT NULL DEFAULT '',
    activity TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_by TEXT REFERENCES staff(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX customers_name ON customers(name COLLATE NOCASE);
ALTER TABLE sales ADD COLUMN customer_id TEXT REFERENCES customers(id);
CREATE INDEX sales_customer ON sales(customer_id, created_at DESC);

-- 3. Apertura de caja (fondo inicial) y arqueo al cerrar
CREATE TABLE cash_openings (
    day TEXT PRIMARY KEY CHECK (day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
    opening_cash_clp INTEGER NOT NULL CHECK (opening_cash_clp BETWEEN 0 AND 9000000000),
    note TEXT NOT NULL DEFAULT '',
    opened_by TEXT NOT NULL REFERENCES staff(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE cash_counts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    day TEXT NOT NULL,
    expected_cash_clp INTEGER NOT NULL,
    counted_cash_clp INTEGER NOT NULL CHECK (counted_cash_clp BETWEEN 0 AND 9000000000),
    difference_clp INTEGER NOT NULL,
    counted_by TEXT NOT NULL REFERENCES staff(id),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX cash_counts_day ON cash_counts(day, id DESC);

-- 5. Devoluciones parciales
CREATE TABLE sale_returns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
    request_key TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES staff(id),
    authorized_by TEXT REFERENCES staff(id),
    reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 500),
    refund_medium TEXT NOT NULL CHECK (refund_medium IN ('efectivo', 'tarjeta', 'transferencia')),
    total_clp INTEGER NOT NULL DEFAULT 0 CHECK (total_clp >= 0),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX sale_returns_sale ON sale_returns(sale_id);
CREATE INDEX sale_returns_created_at ON sale_returns(created_at);
CREATE TABLE sale_return_items (
    return_id INTEGER NOT NULL REFERENCES sale_returns(id) ON DELETE RESTRICT,
    sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    amount_clp INTEGER NOT NULL CHECK (amount_clp >= 0),
    PRIMARY KEY (return_id, product_id)
);
CREATE INDEX sale_return_items_line ON sale_return_items(sale_id, product_id);

-- La base de datos impide devolver más de lo vendido o devolver de una venta anulada, aunque lleguen dos pedidos a la vez.
CREATE TRIGGER sale_return_item_validate
BEFORE INSERT ON sale_return_items
BEGIN
    SELECT CASE
        WHEN (SELECT status FROM sales WHERE id = NEW.sale_id) != 'completed'
        THEN RAISE(ABORT, 'return_sale_not_completed')
        WHEN NOT EXISTS (SELECT 1 FROM sale_items WHERE sale_id = NEW.sale_id AND product_id = NEW.product_id)
        THEN RAISE(ABORT, 'return_item_not_in_sale')
        WHEN NEW.quantity + COALESCE((SELECT SUM(quantity) FROM sale_return_items WHERE sale_id = NEW.sale_id AND product_id = NEW.product_id), 0)
             > (SELECT quantity FROM sale_items WHERE sale_id = NEW.sale_id AND product_id = NEW.product_id)
        THEN RAISE(ABORT, 'return_exceeds_sold')
    END;
END;

-- Una venta con devoluciones ya no se puede anular completa (evita reponer stock dos veces).
CREATE TRIGGER sale_void_blocked_by_returns
BEFORE UPDATE OF status ON sales
WHEN NEW.status = 'voided' AND EXISTS (SELECT 1 FROM sale_returns WHERE sale_id = NEW.id)
BEGIN
    SELECT RAISE(ABORT, 'sale_has_returns');
END;

-- 8. Fotos de producto (se guardan en R2, igual que las promociones)
ALTER TABLE products ADD COLUMN image_key TEXT;
