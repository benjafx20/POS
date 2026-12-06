CREATE TABLE categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE brands (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE suppliers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

ALTER TABLE products ADD COLUMN description TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN cost_price_clp INTEGER CHECK (cost_price_clp BETWEEN 0 AND 9000000000);
ALTER TABLE products ADD COLUMN minimum_stock INTEGER NOT NULL DEFAULT 0 CHECK (minimum_stock >= 0);
ALTER TABLE products ADD COLUMN category_id TEXT REFERENCES categories(id) ON DELETE RESTRICT;
ALTER TABLE products ADD COLUMN brand_id TEXT REFERENCES brands(id) ON DELETE RESTRICT;
ALTER TABLE products ADD COLUMN supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT;
ALTER TABLE products ADD COLUMN version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN mutation_token TEXT;

CREATE INDEX products_category ON products(category_id);
CREATE INDEX products_brand ON products(brand_id);
CREATE INDEX products_supplier ON products(supplier_id);

CREATE TRIGGER product_reference_validate_insert
BEFORE INSERT ON products
BEGIN
    SELECT CASE WHEN NEW.category_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM categories WHERE id = NEW.category_id AND active = 1
    ) THEN RAISE(ABORT, 'inactive_category') END;
    SELECT CASE WHEN NEW.brand_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM brands WHERE id = NEW.brand_id AND active = 1
    ) THEN RAISE(ABORT, 'inactive_brand') END;
    SELECT CASE WHEN NEW.supplier_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM suppliers WHERE id = NEW.supplier_id AND active = 1
    ) THEN RAISE(ABORT, 'inactive_supplier') END;
END;

CREATE TRIGGER product_reference_validate_update
BEFORE UPDATE OF category_id, brand_id, supplier_id ON products
BEGIN
    SELECT CASE WHEN NEW.category_id IS NOT OLD.category_id AND NEW.category_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM categories WHERE id = NEW.category_id AND active = 1
    ) THEN RAISE(ABORT, 'inactive_category') END;
    SELECT CASE WHEN NEW.brand_id IS NOT OLD.brand_id AND NEW.brand_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM brands WHERE id = NEW.brand_id AND active = 1
    ) THEN RAISE(ABORT, 'inactive_brand') END;
    SELECT CASE WHEN NEW.supplier_id IS NOT OLD.supplier_id AND NEW.supplier_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM suppliers WHERE id = NEW.supplier_id AND active = 1
    ) THEN RAISE(ABORT, 'inactive_supplier') END;
END;

CREATE TABLE stock_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_key TEXT NOT NULL UNIQUE,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    changed_by TEXT NOT NULL REFERENCES staff(id),
    change_type TEXT NOT NULL CHECK (change_type IN ('initial', 'adjustment', 'catalog_import', 'sale')),
    previous_stock INTEGER NOT NULL CHECK (previous_stock >= 0),
    new_stock INTEGER NOT NULL CHECK (new_stock >= 0),
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX stock_history_product_time ON stock_history(product_id, created_at DESC);

CREATE TRIGGER stock_history_validate
BEFORE INSERT ON stock_history
BEGIN
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM products
            WHERE id = NEW.product_id AND stock = NEW.previous_stock
        )
        THEN RAISE(ABORT, 'stale_stock_count')
    END;
END;

CREATE TRIGGER stock_history_apply
AFTER INSERT ON stock_history
BEGIN
    UPDATE products SET stock = NEW.new_stock WHERE id = NEW.product_id;
END;

CREATE TABLE price_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    changed_by TEXT NOT NULL REFERENCES staff(id),
    previous_cost_clp INTEGER CHECK (previous_cost_clp BETWEEN 0 AND 9000000000),
    new_cost_clp INTEGER NOT NULL CHECK (new_cost_clp BETWEEN 0 AND 9000000000),
    previous_sale_clp INTEGER CHECK (previous_sale_clp BETWEEN 0 AND 9000000000),
    new_sale_clp INTEGER NOT NULL CHECK (new_sale_clp BETWEEN 0 AND 9000000000),
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX price_history_product_time ON price_history(product_id, created_at DESC);

CREATE TABLE catalog_imports (
    id TEXT PRIMARY KEY,
    created_by TEXT NOT NULL REFERENCES staff(id),
    source_reference TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('previewed', 'applying', 'applied')),
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    applied_at TEXT
);

CREATE TABLE catalog_import_rows (
    import_id TEXT NOT NULL REFERENCES catalog_imports(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL,
    sku TEXT,
    barcode TEXT,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    category_id TEXT REFERENCES categories(id) ON DELETE RESTRICT,
    brand_id TEXT REFERENCES brands(id) ON DELETE RESTRICT,
    supplier_id TEXT REFERENCES suppliers(id) ON DELETE RESTRICT,
    cost_price_clp INTEGER NOT NULL CHECK (cost_price_clp BETWEEN 0 AND 9000000000),
    sale_price_clp INTEGER NOT NULL CHECK (sale_price_clp BETWEEN 0 AND 9000000000),
    previous_cost_clp INTEGER,
    previous_sale_clp INTEGER,
    previous_stock INTEGER NOT NULL CHECK (previous_stock >= 0),
    current_stock INTEGER NOT NULL CHECK (current_stock >= 0),
    minimum_stock INTEGER NOT NULL CHECK (minimum_stock >= 0),
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    previous_version INTEGER,
    is_new INTEGER NOT NULL CHECK (is_new IN (0, 1)),
    PRIMARY KEY (import_id, product_id),
    UNIQUE (import_id, sku),
    UNIQUE (import_id, barcode)
);

CREATE TRIGGER catalog_import_complete
BEFORE UPDATE OF status ON catalog_imports
WHEN NEW.status = 'applied'
BEGIN
    SELECT CASE
        WHEN (SELECT COUNT(*) FROM catalog_import_rows WHERE import_id = NEW.id) = 0
        THEN RAISE(ABORT, 'empty_catalog_import')
    END;
    SELECT CASE
        WHEN (
            SELECT COUNT(*)
            FROM catalog_import_rows rows
            JOIN products ON products.id = rows.product_id
            WHERE rows.import_id = NEW.id AND products.mutation_token = NEW.id
        ) != (SELECT COUNT(*) FROM catalog_import_rows WHERE import_id = NEW.id)
        THEN RAISE(ABORT, 'incomplete_catalog_import')
    END;
END;

DROP TRIGGER sale_item_decrement_stock;

CREATE TRIGGER sale_item_decrement_stock
AFTER INSERT ON sale_items
BEGIN
    INSERT INTO stock_history (
        operation_key, product_id, changed_by, change_type,
        previous_stock, new_stock, reason
    )
    SELECT
        'sale:' || NEW.sale_id || ':' || NEW.product_id,
        products.id,
        sales.cashier_id,
        'sale',
        products.stock,
        products.stock - NEW.quantity,
        'Venta ' || NEW.sale_id
    FROM products
    JOIN sales ON sales.id = NEW.sale_id
    WHERE products.id = NEW.product_id;
END;
