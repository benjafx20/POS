-- Ya no se clasifican productos por gama (Económica/Premium): la gama queda oculta y fija.
-- Esto solo garantiza que exista al menos una fila en "gama" para satisfacer la columna NOT NULL
-- de producto.gama_id y ordenes.gama_id; no se vuelve a exponer en la administración ni al vendedor.
INSERT OR IGNORE INTO gama (nombre) VALUES ('General');
