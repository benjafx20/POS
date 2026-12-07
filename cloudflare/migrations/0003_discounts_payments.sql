CREATE TABLE discount_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 150),
    percentage_bp INTEGER NOT NULL CHECK (percentage_bp BETWEEN 100 AND 10000),
    scope TEXT NOT NULL CHECK (scope IN ('GENERAL', 'CATEGORY', 'BRAND')),
    category_id TEXT REFERENCES categories(id) ON DELETE RESTRICT,
    brand_id TEXT REFERENCES brands(id) ON DELETE RESTRICT,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    CHECK (
        (scope = 'GENERAL' AND category_id IS NULL AND brand_id IS NULL)
        OR (scope = 'CATEGORY' AND category_id IS NOT NULL AND brand_id IS NULL)
        OR (scope = 'BRAND' AND category_id IS NULL AND brand_id IS NOT NULL)
    )
);
CREATE INDEX discount_rules_active_order ON discount_rules(active, percentage_bp DESC, id);

CREATE TABLE discount_rule_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL CHECK (revision >= 0)
);
INSERT INTO discount_rule_state (id, revision) VALUES (1, 0);

CREATE TRIGGER discount_rule_revision_insert
AFTER INSERT ON discount_rules
BEGIN
    UPDATE discount_rule_state SET revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER discount_rule_revision_update
AFTER UPDATE ON discount_rules
BEGIN
    UPDATE discount_rule_state SET revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER discount_rule_revision_delete
AFTER DELETE ON discount_rules
BEGIN
    UPDATE discount_rule_state SET revision = revision + 1 WHERE id = 1;
END;

ALTER TABLE sales ADD COLUMN subtotal_clp INTEGER CHECK (subtotal_clp IS NULL OR subtotal_clp >= 0);
ALTER TABLE sales ADD COLUMN discount_clp INTEGER CHECK (discount_clp IS NULL OR discount_clp >= 0);
ALTER TABLE sales ADD COLUMN iva_clp INTEGER CHECK (iva_clp IS NULL OR iva_clp >= 0);
ALTER TABLE sales ADD COLUMN discount_general_rule_id INTEGER;
ALTER TABLE sales ADD COLUMN discount_general_name TEXT NOT NULL DEFAULT '';
ALTER TABLE sales ADD COLUMN change_clp INTEGER NOT NULL DEFAULT 0 CHECK (change_clp >= 0);

ALTER TABLE sale_items ADD COLUMN subtotal_clp INTEGER NOT NULL DEFAULT 0 CHECK (subtotal_clp >= 0);
ALTER TABLE sale_items ADD COLUMN discount_clp INTEGER NOT NULL DEFAULT 0 CHECK (discount_clp >= 0);
ALTER TABLE sale_items ADD COLUMN discount_percentage_bp INTEGER NOT NULL DEFAULT 0
    CHECK (discount_percentage_bp BETWEEN 0 AND 10000);
ALTER TABLE sale_items ADD COLUMN discount_name TEXT NOT NULL DEFAULT '';
ALTER TABLE sale_items ADD COLUMN discount_omitted INTEGER NOT NULL DEFAULT 0
    CHECK (discount_omitted IN (0, 1));

UPDATE sale_items SET subtotal_clp = line_total_clp;
UPDATE sales SET subtotal_clp = (
    SELECT COALESCE(SUM(subtotal_clp), 0) FROM sale_items WHERE sale_items.sale_id = sales.id
);
UPDATE sales SET discount_clp = 0, iva_clp = NULL;

CREATE TABLE sale_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE RESTRICT,
    medium TEXT NOT NULL CHECK (medium IN ('efectivo', 'tarjeta', 'transferencia')),
    amount_clp INTEGER NOT NULL CHECK (amount_clp BETWEEN 1 AND 999999999),
    amount_received_clp INTEGER,
    card_type TEXT NOT NULL DEFAULT '' CHECK (card_type IN ('', 'debito', 'credito', 'prepago')),
    authorization_code TEXT NOT NULL DEFAULT '' CHECK (length(authorization_code) <= 30),
    CHECK (amount_received_clp IS NULL OR (medium = 'efectivo' AND amount_received_clp >= amount_clp)),
    CHECK (card_type = '' OR medium = 'tarjeta'),
    CHECK (medium != 'efectivo' OR authorization_code = '')
);
CREATE INDEX sale_payments_sale ON sale_payments(sale_id);

CREATE TRIGGER sale_item_validate_totals
BEFORE INSERT ON sale_items
BEGIN
    SELECT CASE
        WHEN NEW.subtotal_clp != NEW.unit_price_clp * NEW.quantity
          OR NEW.discount_clp > NEW.subtotal_clp
          OR NEW.line_total_clp != NEW.subtotal_clp - NEW.discount_clp
          OR (NEW.discount_omitted = 1 AND NEW.discount_clp != 0)
        THEN RAISE(ABORT, 'invalid_sale_item_totals')
    END;
END;

DROP TRIGGER sale_total_validate_lines;

CREATE TRIGGER sale_total_validate_lines
BEFORE UPDATE OF total_clp ON sales
BEGIN
    SELECT CASE
        WHEN (SELECT COUNT(*) FROM sale_items WHERE sale_id = NEW.id) != NEW.expected_lines
        THEN RAISE(ABORT, 'incomplete_sale_lines')
    END;
    SELECT CASE
        WHEN NEW.subtotal_clp IS NULL OR NEW.discount_clp IS NULL OR NEW.iva_clp IS NULL
        THEN RAISE(ABORT, 'missing_sale_totals')
    END;
    SELECT CASE
        WHEN NEW.subtotal_clp != COALESCE((SELECT SUM(subtotal_clp) FROM sale_items WHERE sale_id = NEW.id), 0)
          OR NEW.discount_clp != COALESCE((SELECT SUM(discount_clp) FROM sale_items WHERE sale_id = NEW.id), 0)
          OR NEW.total_clp != COALESCE((SELECT SUM(line_total_clp) FROM sale_items WHERE sale_id = NEW.id), 0)
          OR NEW.total_clp != NEW.subtotal_clp - NEW.discount_clp
          OR NEW.discount_clp > NEW.subtotal_clp
          OR NEW.iva_clp != (NEW.total_clp * 19 + 59) / 119
        THEN RAISE(ABORT, 'invalid_sale_totals')
    END;
    SELECT CASE
        WHEN (NEW.total_clp > 0 AND COALESCE((SELECT SUM(amount_clp) FROM sale_payments WHERE sale_id = NEW.id), 0) != NEW.total_clp)
          OR (NEW.total_clp = 0 AND EXISTS (SELECT 1 FROM sale_payments WHERE sale_id = NEW.id))
        THEN RAISE(ABORT, 'invalid_sale_payments')
    END;
    SELECT CASE
        WHEN NEW.change_clp != COALESCE((
            SELECT SUM(amount_received_clp - amount_clp)
            FROM sale_payments
            WHERE sale_id = NEW.id AND medium = 'efectivo' AND amount_received_clp IS NOT NULL
        ), 0)
        THEN RAISE(ABORT, 'invalid_sale_change')
    END;
END;
