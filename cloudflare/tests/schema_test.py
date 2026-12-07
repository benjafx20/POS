import pathlib
import sqlite3
import unittest
import uuid


ROOT = pathlib.Path(__file__).resolve().parents[1]
MIGRATIONS = sorted((ROOT / "migrations").glob("*.sql"))


def apply_migrations(connection):
    for migration in MIGRATIONS:
        connection.executescript(migration.read_text())


class D1SchemaTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        apply_migrations(self.db)
        self.db.execute(
            "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) "
            "VALUES ('staff-1', 'cashier', 'Cashier', 'cashier', 'salt', 'hash')"
        )
        self.db.execute(
            "INSERT INTO products (id, sku, name, price_clp, stock) VALUES "
            "('pencil', 'P-1', 'Pencil', 125, 2)"
        )
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def charge(self, *, request_key, quantity, ticket_code=None, discount=0, payment_amount=None):
        creation_token = str(uuid.uuid4())
        subtotal = self.db.execute("SELECT price_clp * ? FROM products WHERE id = 'pencil'", (quantity,)).fetchone()[0]
        total = subtotal - discount
        payment_amount = total if payment_amount is None else payment_amount
        iva = (total * 19 + 59) // 119
        self.db.execute("BEGIN")
        try:
            self.db.execute(
                "INSERT OR IGNORE INTO sales "
                "(cashier_id, request_key, creation_token, ticket_code, expected_lines, notification_state, "
                "subtotal_clp, discount_clp, iva_clp) VALUES ('staff-1', ?, ?, ?, 1, ?, ?, ?, ?)",
                (request_key, creation_token, ticket_code, "pending" if ticket_code else "not_applicable", subtotal, discount, iva),
            )
            self.db.execute(
                "INSERT INTO sale_items "
                "(sale_id, product_id, product_name, sku, quantity, unit_price_clp, subtotal_clp, discount_clp, "
                "discount_percentage_bp, discount_name, discount_omitted, line_total_clp) "
                "SELECT (SELECT id FROM sales WHERE creation_token = ?), id, name, sku, ?, price_clp, price_clp * ?, "
                "?, 0, '', 0, price_clp * ? - ? "
                "FROM products WHERE id = 'pencil' AND active = 1",
                (creation_token, quantity, quantity, discount, quantity, discount),
            )
            self.db.execute(
                "INSERT INTO sale_payments (sale_id, medium, amount_clp, amount_received_clp) "
                "SELECT (SELECT id FROM sales WHERE creation_token = ?), 'efectivo', ?, ?",
                (creation_token, payment_amount, payment_amount),
            )
            self.db.execute(
                "UPDATE sales SET total_clp = ? WHERE creation_token = ?",
                (total, creation_token),
            )
            self.db.commit()
        except sqlite3.IntegrityError:
            self.db.rollback()
            raise

    def apply_new_product_import(self, *, current_stock):
        import_id = "import-1"
        self.db.execute(
            "INSERT INTO catalog_imports (id, created_by, source_reference, status, expires_at) "
            "VALUES (?, 'staff-1', 'physical count 2026-11-18', 'previewed', 9999999999)",
            (import_id,),
        )
        self.db.execute(
            "INSERT INTO catalog_import_rows "
            "(import_id, product_id, sku, barcode, name, description, cost_price_clp, sale_price_clp, "
            "previous_stock, current_stock, minimum_stock, active, is_new) "
            "VALUES (?, 'new-book', 'B-1', NULL, 'Book', '', 400, 900, 0, ?, 1, 1, 1)",
            (import_id, current_stock),
        )
        self.db.commit()
        self.db.execute("BEGIN")
        try:
            self.db.execute(
                "UPDATE catalog_imports SET status = 'applying' "
                "WHERE id = ? AND status = 'previewed' AND expires_at > 0",
                (import_id,),
            )
            self.db.execute(
                "INSERT INTO products "
                "(id, sku, barcode, name, description, category_id, brand_id, supplier_id, cost_price_clp, "
                "price_clp, stock, minimum_stock, active, version, mutation_token) "
                "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ? "
                "WHERE EXISTS (SELECT 1 FROM catalog_imports WHERE id = ? AND status = 'applying') "
                "ON CONFLICT(id) DO UPDATE SET sku = excluded.sku, name = excluded.name, "
                "cost_price_clp = excluded.cost_price_clp, price_clp = excluded.price_clp, "
                "minimum_stock = excluded.minimum_stock, active = excluded.active, "
                "version = products.version + 1, mutation_token = excluded.mutation_token "
                "WHERE products.version = ?",
                ("new-book", "B-1", None, "Book", "", None, None, None, 400, 900, 1, 1, import_id, import_id, None),
            )
            self.db.execute(
                "INSERT INTO price_history "
                "(product_id, changed_by, previous_cost_clp, new_cost_clp, previous_sale_clp, new_sale_clp, reason) "
                "SELECT rows.product_id, imports.created_by, rows.previous_cost_clp, rows.cost_price_clp, "
                "rows.previous_sale_clp, rows.sale_price_clp, 'Importación: ' || imports.source_reference "
                "FROM catalog_import_rows rows JOIN catalog_imports imports ON imports.id = rows.import_id "
                "JOIN products ON products.id = rows.product_id WHERE rows.import_id = ? "
                "AND products.mutation_token = imports.id "
                "AND (rows.previous_cost_clp IS NULL OR rows.previous_cost_clp != rows.cost_price_clp "
                "OR rows.previous_sale_clp != rows.sale_price_clp)",
                (import_id,),
            )
            self.db.execute(
                "INSERT INTO stock_history "
                "(operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) "
                "SELECT 'import:' || imports.id || ':' || rows.product_id, rows.product_id, imports.created_by, "
                "'catalog_import', rows.previous_stock, rows.current_stock, 'Fuente verificada: ' || imports.source_reference "
                "FROM catalog_import_rows rows JOIN catalog_imports imports ON imports.id = rows.import_id "
                "JOIN products ON products.id = rows.product_id WHERE rows.import_id = ? "
                "AND products.mutation_token = imports.id",
                (import_id,),
            )
            self.db.execute(
                "UPDATE catalog_imports SET status = 'applied' WHERE id = ? AND status = 'applying'",
                (import_id,),
            )
            self.db.commit()
        except sqlite3.IntegrityError:
            self.db.rollback()
            raise

    def test_sale_snapshots_current_pos_price_and_decrements_stock(self):
        self.db.execute("UPDATE products SET price_clp = 175 WHERE id = 'pencil'")
        self.db.commit()
        self.charge(request_key="one", quantity=2)
        sale = self.db.execute("SELECT total_clp FROM sales").fetchone()
        item = self.db.execute("SELECT unit_price_clp, line_total_clp FROM sale_items").fetchone()
        stock = self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0]
        self.assertEqual(sale, (350,))
        self.assertEqual(item, (175, 350))
        self.assertEqual(stock, 0)
        history = self.db.execute(
            "SELECT change_type, previous_stock, new_stock FROM stock_history"
        ).fetchone()
        self.assertEqual(history, ("sale", 2, 0))

    def test_inventory_writeoff_is_atomic_audited_and_cannot_overdraw_stock(self):
        request_key = str(uuid.uuid4())
        self.db.execute(
            "INSERT INTO stock_history "
            "(operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) "
            "SELECT ?, id, 'staff-1', 'adjustment', stock, stock - 1, ? "
            "FROM products WHERE id = 'pencil' AND active = 1 AND stock >= 1",
            (f"merma:{request_key}", "Merma: Dañado en tienda — Cubierta mojada"),
        )
        history_id = self.db.execute(
            "SELECT id FROM stock_history WHERE operation_key = ?", (f"merma:{request_key}",)
        ).fetchone()[0]
        self.db.execute(
            "INSERT INTO inventory_writeoffs "
            "(request_key, product_id, actor_id, stock_history_id, quantity, reason, observation) "
            "VALUES (?, 'pencil', 'staff-1', ?, 1, 'Dañado en tienda', 'Cubierta mojada')",
            (request_key, history_id),
        )
        self.db.execute(
            "INSERT INTO audit_events "
            "(event_type, actor_id, actor_username, actor_role, target_id, details_json) "
            "VALUES ('merma_stock', 'staff-1', 'cashier', 'cashier', ?, '{}')",
            (request_key,),
        )
        self.db.commit()
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 1)
        self.assertEqual(
            self.db.execute("SELECT COUNT(*) FROM audit_events WHERE event_type = 'merma_stock'").fetchone()[0],
            1,
        )
        self.assertEqual(
            self.db.execute("SELECT change_type FROM stock_history WHERE id = ?", (history_id,)).fetchone()[0],
            "adjustment",
        )

        self.db.execute(
            "INSERT INTO stock_history "
            "(operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) "
            "SELECT ?, id, 'staff-1', 'adjustment', stock, stock - 2, 'Merma' "
            "FROM products WHERE id = 'pencil' AND active = 1 AND stock >= 2",
            ("merma:insufficient",),
        )
        self.assertEqual(
            self.db.execute(
                "SELECT COUNT(*) FROM stock_history WHERE operation_key = 'merma:insufficient'"
            ).fetchone()[0],
            0,
        )
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 1)

    def test_discount_snapshots_and_payment_totals_are_enforced_by_schema(self):
        self.charge(request_key="discounted", quantity=1, discount=25)
        sale = self.db.execute(
            "SELECT subtotal_clp, discount_clp, iva_clp, total_clp FROM sales"
        ).fetchone()
        item = self.db.execute(
            "SELECT subtotal_clp, discount_clp, line_total_clp FROM sale_items"
        ).fetchone()
        self.assertEqual(sale, (125, 25, 16, 100))
        self.assertEqual(item, (125, 25, 100))

    def test_invalid_payment_total_rolls_back_sale_and_stock(self):
        with self.assertRaisesRegex(sqlite3.IntegrityError, "invalid_sale_payments"):
            self.charge(request_key="bad-payment", quantity=1, payment_amount=124)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 0)
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 2)

    def test_discount_rule_scope_and_percentage_constraints(self):
        self.db.execute("INSERT INTO categories (id, name) VALUES ('books', 'Books')")
        self.db.execute(
            "INSERT INTO discount_rules (name, percentage_bp, scope, category_id) "
            "VALUES ('Books', 1250, 'CATEGORY', 'books')"
        )
        self.assertEqual(self.db.execute("SELECT revision FROM discount_rule_state").fetchone()[0], 1)
        self.db.execute("UPDATE discount_rules SET active = 0 WHERE name = 'Books'")
        self.assertEqual(self.db.execute("SELECT revision FROM discount_rule_state").fetchone()[0], 2)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "CHECK constraint failed"):
            self.db.execute(
                "INSERT INTO discount_rules (name, percentage_bp, scope, category_id) "
                "VALUES ('Invalid general', 1000, 'GENERAL', 'books')"
            )
        with self.assertRaisesRegex(sqlite3.IntegrityError, "CHECK constraint failed"):
            self.db.execute(
                "INSERT INTO discount_rules (name, percentage_bp, scope) "
                "VALUES ('Invalid percentage', 10001, 'GENERAL')"
            )

    def test_insufficient_stock_rolls_back_sale_and_stock_changes(self):
        self.charge(request_key="first", quantity=2)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "insufficient_stock"):
            self.charge(request_key="second", quantity=1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 0)

    def test_duplicate_ticket_is_unique_and_failed_replay_does_not_consume_stock(self):
        self.charge(request_key="request-1", quantity=1, ticket_code="T-1")
        with self.assertRaises(sqlite3.IntegrityError):
            self.charge(request_key="request-2", quantity=1, ticket_code="T-1")
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM stock_history").fetchone()[0], 1)

    def test_duplicate_request_key_cannot_charge_twice(self):
        self.charge(request_key="request-1", quantity=1)
        with self.assertRaises(sqlite3.IntegrityError):
            self.charge(request_key="request-1", quantity=1)
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM sales").fetchone()[0], 1)
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 1)

    def test_sale_void_restores_stock_once_and_keeps_void_metadata(self):
        self.charge(request_key="void-once", quantity=2)
        self.db.execute(
            "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) "
            "VALUES ('admin-1', 'admin', 'Admin', 'admin', 'salt', 'hash')"
        )
        self.db.commit()
        sale_id = self.db.execute("SELECT id FROM sales WHERE request_key = 'void-once'").fetchone()[0]
        self.db.execute("BEGIN")
        self.db.execute(
            "INSERT INTO sale_void_operations (sale_id, actor_id, authorized_by, reason, created_at) "
            "VALUES (?, 'admin-1', NULL, 'Venta duplicada', '2026-11-18T12:00:00.000Z')",
            (sale_id,),
        )
        self.db.execute(
            "UPDATE sales SET status = 'voided', void_reason = 'Venta duplicada', "
            "voided_at = '2026-11-18T12:00:00.000Z', voided_by = 'admin-1' "
            "WHERE id = ? AND status = 'completed'",
            (sale_id,),
        )
        self.db.commit()

        self.assertEqual(self.db.execute("SELECT status, void_reason FROM sales WHERE id = ?", (sale_id,)).fetchone(),
                         ("voided", "Venta duplicada"))
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 2)
        self.assertEqual(self.db.execute(
            "SELECT change_type, previous_stock, new_stock FROM stock_history WHERE operation_key = ?",
            (f"void:{sale_id}:pencil",),
        ).fetchone(), ("sale_void", 0, 2))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "sale_already_voided"):
            self.db.execute(
                "INSERT INTO sale_void_operations (sale_id, actor_id, authorized_by, reason, created_at) "
                "VALUES (?, 'admin-1', NULL, 'Repetida', '2026-11-18T12:01:00.000Z')",
                (sale_id,),
            )
        with self.assertRaisesRegex(sqlite3.IntegrityError, "sale_void_operation_immutable"):
            self.db.execute("DELETE FROM sale_void_operations WHERE sale_id = ?", (sale_id,))
        self.db.rollback()
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 2)

    def test_cashier_void_requires_active_admin_and_only_one_active_admin_is_protected(self):
        self.charge(request_key="cashier-void", quantity=1)
        self.db.execute(
            "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) "
            "VALUES ('admin-1', 'admin', 'Admin', 'admin', 'salt', 'hash')"
        )
        self.db.commit()
        sale_id = self.db.execute("SELECT id FROM sales WHERE request_key = 'cashier-void'").fetchone()[0]
        with self.assertRaisesRegex(sqlite3.IntegrityError, "invalid_sale_void_authorization"):
            self.db.execute(
                "INSERT INTO sale_void_operations (sale_id, actor_id, authorized_by, reason, created_at) "
                "VALUES (?, 'staff-1', NULL, 'Motivo', '2026-11-18T12:00:00.000Z')",
                (sale_id,),
            )
        self.db.execute(
            "INSERT INTO sale_void_operations (sale_id, actor_id, authorized_by, reason, created_at) "
            "VALUES (?, 'staff-1', 'admin-1', 'Motivo', '2026-11-18T12:00:00.000Z')",
            (sale_id,),
        )
        self.db.execute(
            "UPDATE sales SET status = 'voided', void_reason = 'Motivo', "
            "voided_at = '2026-11-18T12:00:00.000Z', voided_by = 'staff-1', "
            "void_authorized_by = 'admin-1' WHERE id = ?",
            (sale_id,),
        )
        with self.assertRaisesRegex(sqlite3.IntegrityError, "last_active_admin"):
            self.db.execute("UPDATE staff SET role = 'cashier' WHERE id = 'admin-1'")
        self.db.rollback()
        self.assertEqual(self.db.execute(
            "SELECT role, active FROM staff WHERE id = 'admin-1'",
        ).fetchone(), ("admin", 1))

    def test_daily_report_totals_exclude_voided_sales_but_list_them(self):
        self.charge(request_key="report-voided", quantity=1, discount=25)
        voided_id = self.db.execute(
            "SELECT id FROM sales WHERE request_key = 'report-voided'"
        ).fetchone()[0]
        self.db.execute(
            "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) "
            "VALUES ('admin-1', 'admin', 'Admin', 'admin', 'salt', 'hash')"
        )
        self.db.commit()
        voided_at = "2026-11-18T16:00:00.000Z"
        self.db.execute(
            "INSERT INTO sale_void_operations (sale_id, actor_id, authorized_by, reason, created_at) "
            "VALUES (?, 'admin-1', NULL, 'Anulación de prueba', ?)",
            (voided_id, voided_at),
        )
        self.db.execute(
            "UPDATE sales SET status = 'voided', void_reason = 'Anulación de prueba', "
            "voided_at = ?, voided_by = 'admin-1' WHERE id = ?",
            (voided_at, voided_id),
        )
        self.db.commit()
        self.charge(request_key="report-completed", quantity=1)
        completed_id = self.db.execute(
            "SELECT id FROM sales WHERE request_key = 'report-completed'"
        ).fetchone()[0]
        self.db.execute(
            "UPDATE sales SET created_at = '2026-11-18T15:00:00.000Z' WHERE id = ?",
            (completed_id,),
        )
        self.db.execute(
            "UPDATE sales SET created_at = '2026-11-18T14:00:00.000Z' WHERE id = ?",
            (voided_id,),
        )
        report = self.db.execute(
            "SELECT COUNT(CASE WHEN status = 'completed' THEN 1 END), "
            "SUM(CASE WHEN status = 'completed' THEN total_clp ELSE 0 END), "
            "COUNT(CASE WHEN status = 'voided' THEN 1 END), "
            "SUM(CASE WHEN status = 'voided' THEN total_clp ELSE 0 END) "
            "FROM sales WHERE created_at >= '2026-11-18T03:00:00.000Z' "
            "AND created_at < '2026-11-19T03:00:00.000Z'"
        ).fetchone()
        payments = self.db.execute(
            "SELECT SUM(p.amount_clp) FROM sale_payments p JOIN sales s ON s.id = p.sale_id "
            "WHERE s.status = 'completed' AND s.created_at >= '2026-11-18T03:00:00.000Z' "
            "AND s.created_at < '2026-11-19T03:00:00.000Z'"
        ).fetchone()[0]
        listed = self.db.execute(
            "SELECT status FROM sales WHERE created_at >= '2026-11-18T03:00:00.000Z' "
            "AND created_at < '2026-11-19T03:00:00.000Z' ORDER BY id"
        ).fetchall()
        self.assertEqual(report, (1, 125, 1, 100))
        self.assertEqual(payments, 125)
        self.assertCountEqual([row[0] for row in listed], ["completed", "voided"])

    def test_stock_history_is_optimistic_and_applies_explicit_counts(self):
        self.db.execute(
            "INSERT INTO stock_history "
            "(operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) "
            "VALUES ('adjust-1', 'pencil', 'staff-1', 'adjustment', 2, 5, 'physical count')"
        )
        self.db.commit()
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 5)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "stale_stock_count"):
            self.db.execute(
                "INSERT INTO stock_history "
                "(operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) "
                "VALUES ('adjust-2', 'pencil', 'staff-1', 'adjustment', 2, 7, 'stale count')"
            )
        self.db.rollback()
        self.assertEqual(self.db.execute("SELECT stock FROM products WHERE id = 'pencil'").fetchone()[0], 5)

    def test_verified_import_applies_explicit_stock_and_records_price_and_stock_history(self):
        self.apply_new_product_import(current_stock=6)
        product = self.db.execute(
            "SELECT stock, cost_price_clp, price_clp FROM products WHERE id = 'new-book'"
        ).fetchone()
        self.assertEqual(product, (6, 400, 900))
        stock = self.db.execute(
            "SELECT change_type, previous_stock, new_stock FROM stock_history WHERE product_id = 'new-book'"
        ).fetchone()
        self.assertEqual(stock, ("catalog_import", 0, 6))
        price = self.db.execute(
            "SELECT previous_cost_clp, new_cost_clp, previous_sale_clp, new_sale_clp FROM price_history WHERE product_id = 'new-book'"
        ).fetchone()
        self.assertEqual(price, (None, 400, None, 900))
        self.assertEqual(self.db.execute("SELECT status FROM catalog_imports WHERE id = 'import-1'").fetchone()[0], "applied")

    def test_migrations_do_not_seed_staff_or_catalog_or_alter_stock(self):
        clean = sqlite3.connect(":memory:")
        clean.execute("PRAGMA foreign_keys = ON")
        apply_migrations(clean)
        self.assertEqual(clean.execute("SELECT COUNT(*) FROM staff").fetchone()[0], 0)
        self.assertEqual(clean.execute("SELECT COUNT(*) FROM products").fetchone()[0], 0)
        self.assertEqual(clean.execute("SELECT COUNT(*) FROM categories").fetchone()[0], 0)
        clean.close()

    def test_promotions_require_supported_media_types_and_bounded_display_settings(self):
        promotion_id = str(uuid.uuid4())
        self.db.execute(
            "INSERT INTO promotions (id, title, file_type, object_key, duration_seconds, display_order) "
            "VALUES (?, 'Summer sale', 'image', 'promo/cover.png', 10, 0)",
            (promotion_id,),
        )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO promotions (id, title, file_type, object_key, duration_seconds, display_order) "
                "VALUES (?, 'Unsupported', 'svg', 'promo/active.svg', 10, 0)",
                (str(uuid.uuid4()),),
            )
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO promotions (id, title, file_type, object_key, duration_seconds, display_order) "
                "VALUES (?, 'Too long', 'video', 'promo/video.mp4', 121, 0)",
                (str(uuid.uuid4()),),
            )

    def test_catalog_migration_preserves_existing_stock_and_marks_unknown_cost(self):
        upgraded = sqlite3.connect(":memory:")
        upgraded.execute("PRAGMA foreign_keys = ON")
        upgraded.executescript(MIGRATIONS[0].read_text())
        upgraded.execute(
            "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) "
            "VALUES ('staff-1', 'cashier', 'Cashier', 'cashier', 'salt', 'hash')"
        )
        upgraded.execute(
            "INSERT INTO products (id, sku, name, price_clp, stock) VALUES ('old', 'OLD-1', 'Old book', 2500, 9)"
        )
        upgraded.commit()
        upgraded.executescript(MIGRATIONS[1].read_text())
        self.assertEqual(
            upgraded.execute("SELECT stock, cost_price_clp FROM products WHERE id = 'old'").fetchone(),
            (9, None),
        )
        self.assertEqual(upgraded.execute("SELECT COUNT(*) FROM stock_history").fetchone()[0], 0)
        upgraded.close()

    def test_staff_and_void_migration_preserves_existing_stock_history(self):
        upgraded = sqlite3.connect(":memory:")
        upgraded.execute("PRAGMA foreign_keys = ON")
        for migration in MIGRATIONS[:3]:
            upgraded.executescript(migration.read_text())
        upgraded.execute(
            "INSERT INTO staff (id, username, display_name, role, password_salt, password_hash) "
            "VALUES ('staff-1', 'cashier', 'Cashier', 'cashier', 'salt', 'hash')"
        )
        upgraded.execute(
            "INSERT INTO products (id, sku, name, price_clp, stock) VALUES ('book', 'B-1', 'Book', 500, 2)"
        )
        upgraded.execute(
            "INSERT INTO stock_history "
            "(operation_key, product_id, changed_by, change_type, previous_stock, new_stock, reason) "
            "VALUES ('verified-count', 'book', 'staff-1', 'adjustment', 2, 5, 'Verified count')"
        )
        upgraded.commit()
        upgraded.executescript(MIGRATIONS[3].read_text())
        self.assertEqual(upgraded.execute("SELECT stock FROM products WHERE id = 'book'").fetchone()[0], 5)
        self.assertEqual(
            upgraded.execute(
                "SELECT operation_key, change_type, previous_stock, new_stock FROM stock_history"
            ).fetchone(),
            ("verified-count", "adjustment", 2, 5),
        )
        upgraded.close()


if __name__ == "__main__":
    unittest.main()
