CREATE TRIGGER staff_keep_active_admin
BEFORE UPDATE OF role, active ON staff
WHEN OLD.role = 'admin' AND OLD.active = 1
  AND (NEW.role != 'admin' OR NEW.active != 1)
  AND (SELECT COUNT(*) FROM staff WHERE role = 'admin' AND active = 1) <= 1
BEGIN
    SELECT RAISE(ABORT, 'last_active_admin');
END;

ALTER TABLE sales ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'
    CHECK (status IN ('completed', 'voided'));
ALTER TABLE sales ADD COLUMN void_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE sales ADD COLUMN voided_at TEXT;
ALTER TABLE sales ADD COLUMN voided_by TEXT REFERENCES staff(id) ON DELETE RESTRICT;
ALTER TABLE sales ADD COLUMN void_authorized_by TEXT REFERENCES staff(id) ON DELETE RESTRICT;

CREATE TABLE sale_void_operations (
    sale_id TEXT PRIMARY KEY REFERENCES sales(id) ON DELETE RESTRICT,
    actor_id TEXT NOT NULL REFERENCES staff(id) ON DELETE RESTRICT,
    authorized_by TEXT REFERENCES staff(id) ON DELETE RESTRICT,
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    created_at TEXT NOT NULL
);

CREATE TRIGGER sale_void_operation_validate
BEFORE INSERT ON sale_void_operations
BEGIN
    SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM sales WHERE id = NEW.sale_id AND status = 'completed')
        THEN RAISE(ABORT, 'sale_already_voided')
    END;
    SELECT CASE
        WHEN NOT EXISTS (
            SELECT 1 FROM staff actor
            WHERE actor.id = NEW.actor_id AND actor.active = 1
              AND (
                (actor.role = 'admin' AND NEW.authorized_by IS NULL)
                OR (actor.role = 'cashier' AND EXISTS (
                    SELECT 1 FROM staff approver
                    WHERE approver.id = NEW.authorized_by
                      AND approver.role = 'admin' AND approver.active = 1
                ))
              )
        )
        THEN RAISE(ABORT, 'invalid_sale_void_authorization')
    END;
END;

CREATE TRIGGER sale_void_operation_immutable_update
BEFORE UPDATE ON sale_void_operations
BEGIN
    SELECT RAISE(ABORT, 'sale_void_operation_immutable');
END;

CREATE TRIGGER sale_void_operation_immutable_delete
BEFORE DELETE ON sale_void_operations
BEGIN
    SELECT RAISE(ABORT, 'sale_void_operation_immutable');
END;

CREATE TRIGGER sale_void_metadata_validate
BEFORE UPDATE OF status, void_reason, voided_at, voided_by, void_authorized_by ON sales
BEGIN
    SELECT CASE
        WHEN OLD.status = 'voided'
          AND (NEW.status != OLD.status
            OR NEW.void_reason != OLD.void_reason
            OR NEW.voided_at IS NOT OLD.voided_at
            OR NEW.voided_by IS NOT OLD.voided_by
            OR NEW.void_authorized_by IS NOT OLD.void_authorized_by)
        THEN RAISE(ABORT, 'sale_already_voided')
    END;
    SELECT CASE
        WHEN NEW.status = 'completed'
          AND (NEW.void_reason != '' OR NEW.voided_at IS NOT NULL
            OR NEW.voided_by IS NOT NULL OR NEW.void_authorized_by IS NOT NULL)
        THEN RAISE(ABORT, 'invalid_sale_void_metadata')
    END;
    SELECT CASE
        WHEN NEW.status = 'voided'
          AND (length(trim(NEW.void_reason)) = 0 OR NEW.voided_at IS NULL
            OR NEW.voided_by IS NULL)
        THEN RAISE(ABORT, 'missing_sale_void_metadata')
    END;
    SELECT CASE
        WHEN NEW.status = 'voided' AND NOT EXISTS (
            SELECT 1 FROM sale_void_operations
            WHERE sale_id = NEW.id
              AND actor_id = NEW.voided_by
              AND authorized_by IS NEW.void_authorized_by
              AND reason = NEW.void_reason
              AND created_at = NEW.voided_at
        )
        THEN RAISE(ABORT, 'missing_sale_void_operation')
    END;
    SELECT CASE
        WHEN NEW.status = 'voided' AND NOT EXISTS (
            SELECT 1 FROM staff actor
            WHERE actor.id = NEW.voided_by AND actor.active = 1
              AND (
                (actor.role = 'admin' AND NEW.void_authorized_by IS NULL)
                OR (actor.role = 'cashier' AND EXISTS (
                    SELECT 1 FROM staff approver
                    WHERE approver.id = NEW.void_authorized_by
                      AND approver.role = 'admin' AND approver.active = 1
                ))
              )
        )
        THEN RAISE(ABORT, 'invalid_sale_void_authorization')
    END;
END;

DROP INDEX stock_history_product_time;
DROP TRIGGER sale_item_decrement_stock;
DROP TRIGGER stock_history_validate;
DROP TRIGGER stock_history_apply;
ALTER TABLE stock_history RENAME TO stock_history_legacy;

CREATE TABLE stock_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    operation_key TEXT NOT NULL UNIQUE,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    changed_by TEXT NOT NULL REFERENCES staff(id),
    change_type TEXT NOT NULL CHECK (change_type IN ('initial', 'adjustment', 'catalog_import', 'sale', 'sale_void')),
    previous_stock INTEGER NOT NULL CHECK (previous_stock >= 0),
    new_stock INTEGER NOT NULL CHECK (new_stock >= 0),
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT INTO stock_history (
    id, operation_key, product_id, changed_by, change_type,
    previous_stock, new_stock, reason, created_at
)
SELECT id, operation_key, product_id, changed_by, change_type,
       previous_stock, new_stock, reason, created_at
FROM stock_history_legacy;
DROP TABLE stock_history_legacy;
CREATE INDEX stock_history_product_time ON stock_history(product_id, created_at DESC);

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

CREATE TRIGGER sale_void_restore_stock
AFTER UPDATE OF status ON sales
WHEN OLD.status = 'completed' AND NEW.status = 'voided'
BEGIN
    INSERT INTO stock_history (
        operation_key, product_id, changed_by, change_type,
        previous_stock, new_stock, reason
    )
    SELECT
        'void:' || NEW.id || ':' || sale_items.product_id,
        products.id,
        NEW.voided_by,
        'sale_void',
        products.stock,
        products.stock + sale_items.quantity,
        'Anulación venta ' || NEW.id || ': ' || NEW.void_reason
    FROM sale_items
    JOIN products ON products.id = sale_items.product_id
    WHERE sale_items.sale_id = NEW.id;
END;

CREATE TABLE audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    actor_id TEXT REFERENCES staff(id) ON DELETE SET NULL,
    actor_username TEXT NOT NULL,
    actor_role TEXT NOT NULL,
    target_id TEXT,
    details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json)),
    client_ip TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX audit_events_type_time ON audit_events(event_type, created_at DESC);
CREATE INDEX audit_events_target ON audit_events(target_id, created_at DESC);
