PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('Administrador', 'Cajero', 'Vendedor')),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS login_attempts (
    attempt_key TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gama (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS articulo (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS producto (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT NOT NULL UNIQUE,
    nombre TEXT NOT NULL,
    articulo_id INTEGER NOT NULL REFERENCES articulo(id) ON DELETE RESTRICT,
    gama_id INTEGER NOT NULL REFERENCES gama(id) ON DELETE RESTRICT,
    precio INTEGER NOT NULL CHECK (precio >= 0),
    stock INTEGER NOT NULL CHECK (stock >= 0),
    marca TEXT NOT NULL DEFAULT '',
    codigo_barras TEXT NOT NULL DEFAULT '',
    categoria TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS producto_articulo_gama ON producto(articulo_id, gama_id);

CREATE TABLE IF NOT EXISTS listas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vendedor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    origen TEXT NOT NULL CHECK (origen IN ('FOTO', 'MANUAL')),
    estado TEXT NOT NULL DEFAULT 'EN_REVISION' CHECK (estado IN ('EN_REVISION', 'CONFIRMADA')),
    creada_en TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS detalle_lista (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    lista_id INTEGER NOT NULL REFERENCES listas(id) ON DELETE CASCADE,
    texto_original TEXT NOT NULL,
    cantidad INTEGER NOT NULL DEFAULT 1 CHECK (cantidad > 0),
    articulo_id INTEGER REFERENCES articulo(id) ON DELETE RESTRICT,
    estado TEXT NOT NULL CHECK (estado IN ('RECONOCIDO', 'DUDOSO', 'NO_ENCONTRADO', 'CORREGIDO')),
    confianza REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS detalle_lista_lista ON detalle_lista(lista_id);
CREATE TABLE IF NOT EXISTS sinonimos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    texto TEXT NOT NULL UNIQUE,
    articulo_id INTEGER NOT NULL REFERENCES articulo(id) ON DELETE CASCADE,
    aprobado INTEGER NOT NULL DEFAULT 0 CHECK (aprobado IN (0, 1))
);

CREATE TABLE IF NOT EXISTS ordenes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    numero_ticket TEXT NOT NULL UNIQUE,
    lista_id INTEGER REFERENCES listas(id) ON DELETE SET NULL,
    gama_id INTEGER NOT NULL REFERENCES gama(id) ON DELETE RESTRICT,
    vendedor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    cajero_id INTEGER REFERENCES users(id) ON DELETE RESTRICT,
    estado TEXT NOT NULL DEFAULT 'PENDIENTE' CHECK (estado IN ('PENDIENTE', 'PAGADA', 'ANULADA')),
    total INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0),
    creada_en TEXT NOT NULL,
    pagada_en TEXT,
    pos_venta_id TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS detalle_orden (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    orden_id INTEGER NOT NULL REFERENCES ordenes(id) ON DELETE CASCADE,
    producto_id INTEGER NOT NULL REFERENCES producto(id) ON DELETE RESTRICT,
    cantidad INTEGER NOT NULL CHECK (cantidad > 0),
    precio_unitario INTEGER NOT NULL CHECK (precio_unitario >= 0)
);
CREATE INDEX IF NOT EXISTS detalle_orden_orden ON detalle_orden(orden_id);

CREATE TRIGGER IF NOT EXISTS orden_pago_stock_guard
BEFORE UPDATE OF estado ON ordenes
WHEN NEW.estado = 'PAGADA' AND OLD.estado = 'PENDIENTE' AND NEW.cajero_id IS NOT NULL
BEGIN
    SELECT CASE WHEN EXISTS (
        SELECT 1
        FROM detalle_orden d JOIN producto p ON p.id = d.producto_id
        WHERE d.orden_id = OLD.id
        GROUP BY p.id
        HAVING p.stock < SUM(d.cantidad)
    ) THEN RAISE(ABORT, 'INSUFFICIENT_STOCK') END;
END;

CREATE TRIGGER IF NOT EXISTS orden_pago_stock_decrement
AFTER UPDATE OF estado ON ordenes
WHEN NEW.estado = 'PAGADA' AND OLD.estado = 'PENDIENTE' AND NEW.cajero_id IS NOT NULL
BEGIN
    UPDATE producto
    SET stock = stock - (
        SELECT SUM(d.cantidad) FROM detalle_orden d
        WHERE d.orden_id = NEW.id AND d.producto_id = producto.id
    )
    WHERE id IN (SELECT producto_id FROM detalle_orden WHERE orden_id = NEW.id);
END;

