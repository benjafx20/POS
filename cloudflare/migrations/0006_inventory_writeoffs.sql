CREATE TABLE inventory_writeoffs (
    request_key TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    actor_id TEXT NOT NULL REFERENCES staff(id) ON DELETE RESTRICT,
    stock_history_id INTEGER NOT NULL UNIQUE REFERENCES stock_history(id) ON DELETE RESTRICT,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
    observation TEXT NOT NULL CHECK (length(trim(observation)) > 0),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX inventory_writeoffs_product_time ON inventory_writeoffs(product_id, created_at DESC);
CREATE INDEX inventory_writeoffs_actor_time ON inventory_writeoffs(actor_id, created_at DESC);
