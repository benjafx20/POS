CREATE INDEX sales_status_created ON sales(status, created_at DESC);
CREATE INDEX sales_cashier_created ON sales(cashier_id, created_at DESC);
CREATE INDEX sale_payments_medium_sale ON sale_payments(medium, sale_id);
CREATE INDEX products_active_category ON products(active, category_id, name COLLATE NOCASE);
CREATE INDEX products_active_stock_minimum ON products(active, stock, minimum_stock);
