import pathlib
import sqlite3
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]


class D1SchemaTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        for migration in sorted((ROOT / "migrations").glob("*.sql")):
            self.db.executescript(migration.read_text())
        self.db.execute(
            "INSERT INTO users(username,password_hash,role) VALUES('cashier','x','Cajero')"
        )
        self.db.execute(
            "INSERT INTO users(username,password_hash,role) VALUES('seller','x','Vendedor')"
        )
        self.db.execute("INSERT INTO gama(nombre) VALUES('ECONOMICA')")
        self.db.execute("INSERT INTO articulo(nombre) VALUES('Lápiz')")
        self.db.execute(
            "INSERT INTO producto(sku,nombre,articulo_id,gama_id,precio,stock) "
            "VALUES('P1','Lápiz',1,1,100,2)"
        )

    def tearDown(self):
        self.db.close()

    def create_order(self, ticket, quantity):
        self.db.execute(
            "INSERT INTO ordenes(numero_ticket,gama_id,vendedor_id,total,creada_en) "
            "VALUES(?,1,2,?,'now')",
            (ticket, quantity * 100),
        )
        order_id = self.db.execute(
            "SELECT id FROM ordenes WHERE numero_ticket=?", (ticket,)
        ).fetchone()[0]
        self.db.execute(
            "INSERT INTO detalle_orden(orden_id,producto_id,cantidad,precio_unitario) "
            "VALUES(?,1,?,100)",
            (order_id, quantity),
        )
        return order_id

    def test_creating_ticket_does_not_reserve_stock_and_payment_decrements_it(self):
        order_id = self.create_order("T-CASH", 1)
        self.assertEqual(self.db.execute("SELECT stock FROM producto").fetchone()[0], 2)

        self.db.execute(
            "UPDATE ordenes SET estado='PAGADA',cajero_id=1 WHERE id=?", (order_id,)
        )
        self.assertEqual(self.db.execute("SELECT stock FROM producto").fetchone()[0], 1)

    def test_pos_mark_sold_does_not_change_analyzer_stock(self):
        order_id = self.create_order("T-POS", 2)
        self.db.execute(
            "UPDATE ordenes SET estado='PAGADA',pos_venta_id='42' WHERE id=?",
            (order_id,),
        )
        self.assertEqual(self.db.execute("SELECT stock FROM producto").fetchone()[0], 2)

    def test_insufficient_stock_rejects_payment_atomically(self):
        order_id = self.create_order("T-LOW", 3)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "INSUFFICIENT_STOCK"):
            self.db.execute(
                "UPDATE ordenes SET estado='PAGADA',cajero_id=1 WHERE id=?",
                (order_id,),
            )
        self.assertEqual(self.db.execute("SELECT stock FROM producto").fetchone()[0], 2)
        self.assertEqual(
            self.db.execute("SELECT estado FROM ordenes WHERE id=?", (order_id,)).fetchone()[0],
            "PENDIENTE",
        )

    def test_product_stock_has_no_default(self):
        with self.assertRaisesRegex(sqlite3.IntegrityError, "stock"):
            self.db.execute(
                "INSERT INTO producto(sku,nombre,articulo_id,gama_id,precio) "
                "VALUES('P2','Borrador',1,1,50)"
            )

    def test_only_the_last_active_administrator_cannot_be_demoted_or_disabled(self):
        admin_id = self.db.execute(
            "INSERT INTO users(username,password_hash,role) VALUES('admin','x','Administrador') RETURNING id"
        ).fetchone()[0]
        self.db.commit()
        with self.assertRaisesRegex(sqlite3.IntegrityError, "last_active_admin"):
            self.db.execute("UPDATE users SET active = 0 WHERE id = ?", (admin_id,))
        self.assertEqual(self.db.execute("SELECT active FROM users WHERE id = ?", (admin_id,)).fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
