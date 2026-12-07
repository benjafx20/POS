-- Port del analizador Django vigente: listas guardadas y reutilizables, producto elegido por línea,
-- referencia (nombre de la cotización) del ticket y códigos de barras asociados por el vendedor.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS colegio (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS curso (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    colegio_id INTEGER NOT NULL REFERENCES colegio(id) ON DELETE CASCADE,
    nombre TEXT NOT NULL,
    UNIQUE (colegio_id, nombre)
);

ALTER TABLE listas ADD COLUMN nombre TEXT NOT NULL DEFAULT '';
ALTER TABLE listas ADD COLUMN categoria TEXT NOT NULL DEFAULT '';
ALTER TABLE listas ADD COLUMN anio_escolar INTEGER;
ALTER TABLE listas ADD COLUMN colegio_id INTEGER REFERENCES colegio(id) ON DELETE SET NULL;
ALTER TABLE listas ADD COLUMN curso_id INTEGER REFERENCES curso(id) ON DELETE SET NULL;
-- «origen» solo admite FOTO o MANUAL: una lista reutilizada guarda aquí de cuál se copió y la API la informa como REUTILIZADA.
ALTER TABLE listas ADD COLUMN reutilizada_de INTEGER REFERENCES listas(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS listas_creada ON listas(creada_en DESC, id DESC);

ALTER TABLE detalle_lista ADD COLUMN producto_id INTEGER REFERENCES producto(id) ON DELETE RESTRICT;
ALTER TABLE detalle_lista ADD COLUMN producto_fijado INTEGER NOT NULL DEFAULT 0 CHECK (producto_fijado IN (0, 1));
CREATE INDEX IF NOT EXISTS detalle_lista_producto ON detalle_lista(producto_id);

ALTER TABLE ordenes ADD COLUMN referencia TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS codigo_asociado (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    codigo TEXT NOT NULL UNIQUE,
    producto_id INTEGER NOT NULL REFERENCES producto(id) ON DELETE CASCADE,
    creado_en TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS codigo_asociado_producto ON codigo_asociado(producto_id);
CREATE INDEX IF NOT EXISTS producto_codigo_barras ON producto(codigo_barras);
