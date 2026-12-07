-- Boleta o factura (solo REGISTRO interno; no emite documentos ante el SII).
-- Igual al modelo Venta del POS de referencia: tipo_documento, rut_receptor, razon_social, giro, direccion_receptor.
-- Las ventas existentes quedan como «boleta» sin datos de receptor.
ALTER TABLE sales ADD COLUMN document_type TEXT NOT NULL DEFAULT 'boleta' CHECK (document_type IN ('boleta', 'factura'));
ALTER TABLE sales ADD COLUMN receiver_rut TEXT NOT NULL DEFAULT '' CHECK (length(receiver_rut) <= 12);
ALTER TABLE sales ADD COLUMN receiver_business_name TEXT NOT NULL DEFAULT '' CHECK (length(receiver_business_name) <= 200);
ALTER TABLE sales ADD COLUMN receiver_activity TEXT NOT NULL DEFAULT '' CHECK (length(receiver_activity) <= 150);
ALTER TABLE sales ADD COLUMN receiver_address TEXT NOT NULL DEFAULT '' CHECK (length(receiver_address) <= 250);

-- Regla cruzada de la referencia (CheckConstraint): una factura exige los cuatro datos; una boleta no lleva ninguno.
CREATE TRIGGER sales_document_validate_insert
BEFORE INSERT ON sales
WHEN (NEW.document_type = 'factura' AND (NEW.receiver_rut = '' OR NEW.receiver_business_name = '' OR NEW.receiver_activity = '' OR NEW.receiver_address = ''))
  OR (NEW.document_type = 'boleta' AND (NEW.receiver_rut <> '' OR NEW.receiver_business_name <> '' OR NEW.receiver_activity <> '' OR NEW.receiver_address <> ''))
BEGIN
  SELECT RAISE(ABORT, 'invalid_sale_document');
END;

CREATE TRIGGER sales_document_validate_update
BEFORE UPDATE OF document_type, receiver_rut, receiver_business_name, receiver_activity, receiver_address ON sales
WHEN (NEW.document_type = 'factura' AND (NEW.receiver_rut = '' OR NEW.receiver_business_name = '' OR NEW.receiver_activity = '' OR NEW.receiver_address = ''))
  OR (NEW.document_type = 'boleta' AND (NEW.receiver_rut <> '' OR NEW.receiver_business_name <> '' OR NEW.receiver_activity <> '' OR NEW.receiver_address <> ''))
BEGIN
  SELECT RAISE(ABORT, 'invalid_sale_document');
END;
