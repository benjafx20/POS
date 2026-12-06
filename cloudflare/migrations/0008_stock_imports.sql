CREATE TABLE stock_imports (
    id TEXT PRIMARY KEY,
    created_by TEXT NOT NULL REFERENCES staff(id),
    source_reference TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('replace', 'add')),
    status TEXT NOT NULL CHECK (status IN ('previewed', 'applying', 'applied')),
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    applied_at TEXT
);

CREATE TABLE stock_import_rows (
    import_id TEXT NOT NULL REFERENCES stock_imports(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    sku TEXT,
    barcode TEXT,
    product_name TEXT NOT NULL,
    requested_quantity INTEGER NOT NULL CHECK (requested_quantity >= 0),
    previous_stock INTEGER NOT NULL CHECK (previous_stock >= 0),
    new_stock INTEGER NOT NULL CHECK (new_stock >= 0),
    PRIMARY KEY (import_id, product_id)
);

ALTER TABLE stock_history ADD COLUMN stock_import_id TEXT REFERENCES stock_imports(id);

CREATE TRIGGER stock_import_complete
BEFORE UPDATE OF status ON stock_imports
WHEN NEW.status = 'applied'
BEGIN
    SELECT CASE
        WHEN (SELECT COUNT(*) FROM stock_import_rows WHERE import_id = NEW.id) = 0
        THEN RAISE(ABORT, 'empty_stock_import')
    END;
    SELECT CASE
        WHEN (
            SELECT COUNT(*)
            FROM stock_import_rows rows
            JOIN products ON products.id = rows.product_id
            JOIN stock_history history
              ON history.stock_import_id = rows.import_id
             AND history.product_id = rows.product_id
            WHERE rows.import_id = NEW.id
              AND products.stock = rows.new_stock
        ) != (SELECT COUNT(*) FROM stock_import_rows WHERE import_id = NEW.id)
        THEN RAISE(ABORT, 'incomplete_stock_import')
    END;
END;
