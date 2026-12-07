CREATE TABLE staff (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'cashier')),
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    staff_id TEXT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE products (
    id TEXT PRIMARY KEY,
    sku TEXT UNIQUE,
    barcode TEXT UNIQUE,
    name TEXT NOT NULL,
    price_clp INTEGER NOT NULL CHECK (price_clp BETWEEN 0 AND 9000000000),
    stock INTEGER NOT NULL CHECK (stock >= 0),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    CHECK (sku IS NOT NULL OR barcode IS NOT NULL)
);
CREATE INDEX products_name ON products(name COLLATE NOCASE);

CREATE TABLE sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cashier_id TEXT NOT NULL REFERENCES staff(id),
    request_key TEXT NOT NULL UNIQUE,
    creation_token TEXT NOT NULL UNIQUE,
    ticket_code TEXT UNIQUE,
    expected_lines INTEGER NOT NULL CHECK (expected_lines > 0),
    total_clp INTEGER NOT NULL DEFAULT 0 CHECK (total_clp >= 0),
    notification_state TEXT NOT NULL DEFAULT 'not_applicable'
        CHECK (notification_state IN ('not_applicable', 'pending', 'confirmed')),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX sales_created_at ON sales(created_at DESC);

CREATE TABLE sale_items (
    sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    product_name TEXT NOT NULL,
    sku TEXT,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    unit_price_clp INTEGER NOT NULL CHECK (unit_price_clp >= 0),
    line_total_clp INTEGER NOT NULL CHECK (line_total_clp >= 0),
    PRIMARY KEY (sale_id, product_id)
);

CREATE TRIGGER sale_item_validate_stock
BEFORE INSERT ON sale_items
BEGIN
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM products
            WHERE id = NEW.product_id AND active = 1 AND stock >= NEW.quantity
        )
        THEN RAISE(ABORT, 'insufficient_stock_or_inactive_product')
    END;
END;

CREATE TRIGGER sale_item_decrement_stock
AFTER INSERT ON sale_items
BEGIN
    UPDATE products SET stock = stock - NEW.quantity WHERE id = NEW.product_id;
END;

CREATE TRIGGER sale_total_validate_lines
BEFORE UPDATE OF total_clp ON sales
BEGIN
    SELECT CASE
        WHEN (SELECT COUNT(*) FROM sale_items WHERE sale_id = NEW.id) != NEW.expected_lines
        THEN RAISE(ABORT, 'incomplete_sale_lines')
    END;
    SELECT CASE
        WHEN NEW.total_clp != COALESCE(
            (SELECT SUM(line_total_clp) FROM sale_items WHERE sale_id = NEW.id), 0
        )
        THEN RAISE(ABORT, 'invalid_sale_total')
    END;
END;
