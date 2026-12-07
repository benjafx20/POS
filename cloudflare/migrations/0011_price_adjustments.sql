-- Ajustes de precios masivos con historial (equivale a HistorialCambioPrecio del POS de referencia).
-- Cada ajuste deja UNA fila aquí (regla legible + muestra de hasta 15 cambios) y además una fila por
-- producto en price_history, para que el historial de cada producto siga completo.
CREATE TABLE price_adjustments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_by TEXT NOT NULL REFERENCES staff(id),
    kind TEXT NOT NULL CHECK (kind IN ('margen', 'personalizado')),
    scope TEXT NOT NULL CHECK (scope IN ('todos', 'categoria')),
    category_id TEXT REFERENCES categories(id) ON DELETE RESTRICT,
    category_name TEXT NOT NULL DEFAULT '',
    target_field TEXT NOT NULL CHECK (target_field IN ('venta', 'costo')),
    rule TEXT NOT NULL CHECK (length(rule) BETWEEN 1 AND 200),
    -- NOT NULL a propósito: la aplicación inserta aquí el conteo de productos realmente actualizados
    -- y deja NULL si alguno cambió entre la lectura y la escritura, lo que revierte todo el lote.
    affected_products INTEGER NOT NULL CHECK (affected_products > 0),
    skipped_products INTEGER NOT NULL DEFAULT 0 CHECK (skipped_products >= 0),
    detail_json TEXT NOT NULL DEFAULT '[]',
    mutation_token TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    CHECK ((scope = 'categoria') = (category_id IS NOT NULL))
);
CREATE INDEX price_adjustments_time ON price_adjustments(created_at DESC);
