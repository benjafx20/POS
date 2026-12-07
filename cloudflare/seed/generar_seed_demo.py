"""Genera los DATOS DE PRUEBA (catálogo real + STOCK SIMULADO) para el POS y el analizador, a partir de «Lista de productos.xlsx».

SOLO PARA PROBAR. El stock es inventado (determinista según el SKU); los nombres y precios son los del archivo, sin modificar.
No se usa en producción. Requiere pandas y openpyxl únicamente para regenerar: los archivos de salida ya vienen incluidos.

    python seed/generar_seed_demo.py "../Lista de productos.xlsx"
Salidas: seed/demo_catalogo_stock_simulado.sql, seed/csv/catalogo_pos_demo_NN.csv (≤100 filas) y el SQL del analizador.
"""
import csv, hashlib, os, subprocess, sys, tempfile, uuid
from pathlib import Path
import pandas as pd

AQUI = Path(__file__).resolve().parent
ANALIZADOR = AQUI.parent.parent.parent / "analizador" / "cloudflare" / "seed"
NS = uuid.UUID("6f1c3e0a-4b7d-4c59-9a3e-5d1e2f8a9b10")
CABECERA = ("-- DATOS DE PRUEBA: catálogo real de la librería con STOCK SIMULADO (inventado, determinista por SKU).\n"
            "-- Úsalo solo en una base de DESARROLLO (--local). No lo apliques a una base real (--remote).\n")


def stock_simulado(sku):
    h = int(hashlib.sha256(sku.encode()).hexdigest()[:8], 16)
    r = h % 100
    if r < 6: return 0                      # sin stock
    if r < 18: return 1 + (h // 100) % 5    # stock bajo (1 a 5)
    return 6 + (h // 100) % 55              # stock normal (6 a 60)


def q(valor):
    return "NULL" if valor is None else "'" + str(valor).replace("'", "''") + "'"


def lotes(filas, tam=100):
    for i in range(0, len(filas), tam): yield filas[i:i + tam]


def cargar(xlsx):
    origen = pd.read_excel(xlsx, dtype=str, keep_default_na=False)
    origen.columns = ["id_origen", "sku", "nombre", "precio", "iva", "barras", "desc", "proveedor"]
    with tempfile.TemporaryDirectory() as tmp:   # clasificación (marca, categoría, artículo, gama) con la herramienta del analizador Django
        subprocess.run([sys.executable, str(AQUI / "limpiar_catalogo.py"), str(Path(xlsx).resolve())], cwd=tmp, check=True, capture_output=True)
        ana = pd.read_csv(Path(tmp) / "analisis_catalogo.csv", dtype=str, keep_default_na=False)
    ana = ana.set_index("sku")
    filas, vistos = [], set()
    for _, r in origen.iterrows():
        a = ana.loc[r.sku]
        barras = r.barras.strip()
        if barras and barras in vistos: barras = ""      # el POS exige código de barras único: se conserva el primero
        if barras: vistos.add(barras)
        filas.append({"sku": r.sku, "nombre": r.nombre, "precio": int(round(float(r.precio))), "barras": barras, "stock": stock_simulado(r.sku),
                      "marca": a.marca, "categoria": a.categoria, "articulo": a.articulo_nombre or r.nombre[:120], "gama": a.gama or "ECONOMICA"})
    return filas


def sql_pos(filas):
    cats = sorted({f["categoria"] for f in filas if f["categoria"]})
    marcas = sorted({f["marca"] for f in filas if f["marca"]}, key=str.lower)
    cid = {c: str(uuid.uuid5(NS, "cat:" + c)) for c in cats}
    bid = {m: str(uuid.uuid5(NS, "brand:" + m)) for m in marcas}
    out = [CABECERA, "PRAGMA foreign_keys = ON;\n"]
    out.append("INSERT INTO categories (id, name) VALUES\n" + ",\n".join(f"({q(cid[c])}, {q(c)})" for c in cats) + ";\n")
    out.append("INSERT INTO brands (id, name) VALUES\n" + ",\n".join(f"({q(bid[m])}, {q(m)})" for m in marcas) + ";\n")
    for lote in lotes(filas):
        vals = ",\n".join(f"({q(str(uuid.uuid5(NS, 'sku:' + f['sku'])))}, {q(f['sku'])}, {q(f['barras'] or None)}, {q(f['nombre'])}, {q(cid.get(f['categoria']))}, {q(bid.get(f['marca']))}, "
                          f"{f['precio']}, {f['stock']}, 5, 1)" for f in lote)
        out.append("INSERT INTO products (id, sku, barcode, name, category_id, brand_id, price_clp, stock, minimum_stock, active) VALUES\n" + vals + ";\n")
    return "\n".join(out)


def sql_analizador(filas):
    out = [CABECERA, "PRAGMA foreign_keys = ON;\n", "INSERT OR IGNORE INTO gama (nombre) VALUES ('ECONOMICA'), ('PREMIUM');\n"]
    articulos = sorted({f["articulo"] for f in filas})
    for lote in lotes(articulos):
        out.append("INSERT OR IGNORE INTO articulo (nombre) VALUES\n" + ",\n".join(f"({q(a)})" for a in lote) + ";\n")
    for f in filas:
        out.append("INSERT INTO producto (sku, nombre, articulo_id, gama_id, precio, stock, marca, codigo_barras, categoria) VALUES "
                   f"({q(f['sku'])}, {q(f['nombre'])}, (SELECT id FROM articulo WHERE nombre = {q(f['articulo'])}), (SELECT id FROM gama WHERE nombre = {q(f['gama'])}), "
                   f"{f['precio']}, {f['stock']}, {q(f['marca'])}, {q(f['barras'])}, {q(f['categoria'])});")
    return "\n".join(out) + "\n"


def csv_pos(filas):
    carpeta = AQUI / "csv"
    carpeta.mkdir(exist_ok=True)
    for viejo in carpeta.glob("catalogo_pos_demo_*.csv"): viejo.unlink()
    for n, lote in enumerate(lotes(filas), 1):
        with open(carpeta / f"catalogo_pos_demo_{n:02d}.csv", "w", encoding="utf-8", newline="") as f:
            w = csv.writer(f)
            w.writerow(["sku", "barcode", "category", "brand", "supplier", "name", "description", "cost_price_clp", "sale_price_clp", "current_stock", "minimum_stock", "active"])
            for x in lote: w.writerow([x["sku"], x["barras"], "", "", "", x["nombre"], "", 0, x["precio"], x["stock"], 5, "true"])   # costo 0 = desconocido: el archivo no lo trae y la importación del POS exige un entero


if __name__ == "__main__":
    filas = cargar(sys.argv[1])
    (AQUI / "demo_catalogo_stock_simulado.sql").write_text(sql_pos(filas), encoding="utf-8")
    ANALIZADOR.mkdir(parents=True, exist_ok=True)
    (ANALIZADOR / "demo_catalogo_stock_simulado.sql").write_text(sql_analizador(filas), encoding="utf-8")
    csv_pos(filas)
    ceros = sum(f["stock"] == 0 for f in filas); bajos = sum(0 < f["stock"] <= 5 for f in filas)
    print(f"{len(filas)} productos · sin stock: {ceros} · stock bajo (1-5): {bajos} · sin código de barras: {sum(not f['barras'] for f in filas)}")
