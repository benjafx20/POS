"""Análisis del catálogo de la librería (Lista_de_productos.xlsx). NO modifica los datos originales.

Qué hace:
  1. Corrige los caracteres rotos (el archivo viene en codificación Mac Roman mal leída).
  2. Normaliza nombres, extrae marca, medida y N° de hojas.
  3. Asigna un artículo genérico y una categoría (reglas por palabras clave).
  4. Marca duplicados, productos no escolares y filas a revisar.
  5. Propone la gama (ECONOMICA / PREMIUM) dentro de cada grupo comparable.
Genera: catalogo_original.csv (copia literal), mapa_propuesto.csv (artículo/gama/stock sugeridos por SKU,
revisable) y analisis_catalogo.csv (análisis completo).
Uso:  python limpiar_catalogo.py Lista_de_productos.xlsx
"""
import re, sys, unicodedata
import pandas as pd

# ---------- 1. codificación ----------
EXTRA = {'ç', 'î', 'ê', '¼'}            # caracteres Latin-1 que en realidad son Mac Roman (Á, Ó, Í, º)
def arreglar(texto):
    out = []
    for ch in str(texto):
        o = ord(ch)
        if 0x80 <= o <= 0x9F or ch in EXTRA:
            out.append(bytes([o]).decode('mac_roman'))
        elif ch == 'Ë':
            out.append('Á')
        else:
            out.append(ch)
    t = ''.join(out)
    return t.replace('DISE?OS', 'DISEÑOS').strip()

def norm(t):
    t = unicodedata.normalize('NFD', str(t).lower())
    t = ''.join(c for c in t if unicodedata.category(c) != 'Mn')
    return re.sub(r'\s+', ' ', re.sub(r'[^a-z0-9 ]', ' ', t)).strip()

ABREV = [(r'\bcuad\b|\bcuader\b', 'cuaderno'), (r'\badh\b', 'adhesivo'), (r'\bmarcadpr\b', 'marcador'), (r'\bplastiscina\b', 'plasticina'),
         (r'\becolapiz\b', 'lapiz'), (r'\best\b', 'estuche')]
def expandir(n):
    for p, r in ABREV: n = re.sub(p, r, n)
    return n

# ---------- 2. marca / medida ----------
MARCAS = ['FABER CASTELL', 'FABER-CASTELL', 'HOT WHEELS', 'HOTWHEELS', 'TORRE', 'RHEIN', 'MURANO', 'MOTARRO', 'ARTEL', 'PILOT', 'FILGO', 'GIOTTO', 'BIC',
          'ADETEC', 'LAVORO', 'COLON', 'EXLIN', 'ADIX', 'AUCA', 'FULTONS', 'FULLTONS', 'SOPENA', 'SCOTCH', 'PRITT', 'CASIO', 'STABILO', 'STAEDTLER', 'PELIKAN',
          'MAPED', 'TRATTO', 'KADIO', 'BARBIE', 'PLAYCOLOR', 'JOVI', 'PAPER MATE']
def marca(nombre):
    n = nombre.upper()
    for m in MARCAS:
        if re.search(r'\b' + re.escape(m) + r'\b', n): return m.replace('-', ' ').replace('HOTWHEELS', 'HOT WHEELS').title()
    return ''

UNI = {'cms': 'cm', 'cm': 'cm', 'mm': 'mm', 'mts': 'm', 'mt': 'm', 'gr': 'g', 'grs': 'g', 'g': 'g', 'ml': 'ml', 'lt': 'l', 'kg': 'kg'}
def medida(n):
    m = re.search(r'(\d+(?:[.,]\d+)?)\s*(cms|cm|mm|mts|mt|grs|gr|g|ml|lt|kg)\b', n)
    return f"{m.group(1).replace(',', '.')} {UNI[m.group(2)]}" if m else ''
def hojas(n):
    m = re.search(r'(\d{2,3})\s*(hjs|hojas|h)\b', n)
    return int(m.group(1)) if m else None

# ---------- 3. artículo y categoría ----------
REGLAS = [  # (articulo, categoria, patrón sobre texto normalizado)  -- el orden importa
    ('NOESCOLAR', 'No escolar', r'barbie|hot ?wheels|muneca|juguete|guirnalda|fiestas patrias|banderin|^bandera|decoracion|disfraz|globo|juego de cartas'),
    ('GENERICO', 'No escolar', r'^articulos de (libreria|oficina)'),
    ('Cuaderno universitario', 'Cuadernos y libros', r'^cuaderno.*\b(univ|universitario)\b'),
    ('Cuaderno college', 'Cuadernos y libros', r'^cuaderno.*\bcollege\b|^cuaderno.*\bcol\b'),
    ('Cuaderno croquis', 'Cuadernos y libros', r'croquera|croquis'),
    ('Cuaderno', 'Cuadernos y libros', r'^cuaderno'),
    ('Anotador / libreta', 'Cuadernos y libros', r'anotador|libreta|agenda'),
    ('Diccionario', 'Cuadernos y libros', r'diccionario'),
    ('Libro', 'Cuadernos y libros', r'^libro'),
    ('Portaminas', 'Escritura', r'portamina|^minas'),
    ('Marcador', 'Escritura', r'marcador|plumon|rotulador|sharpie'),
    ('Destacador', 'Escritura', r'destacador|resaltador'),
    ('Corrector', 'Escritura', r'corrector'),
    ('Lápiz pasta', 'Escritura', r'lapiz pasta|boligrafo|lapiz gel|lapiz tinta gel|^lapiz.*\bgel\b'),
    ('Lápiz grafito', 'Escritura', r'lapiz grafito|^lapiz.*grafito|lapiz mina'),
    ('Lápices de colores', 'Dibujo y arte', r'^(estuche )?lapi(z|ces)( de)? (colo|cera)|^lapices? colo|^lapiz cera'),
    ('Lápiz', 'Escritura', r'^lapiz|^lapices'),
    ('Goma de borrar', 'Escritura', r'^goma (de )?borrar|^goma\b(?!.*(eva|pegar|adhesiv))'),
    ('Sacapuntas', 'Escritura', r'sacapunta'),
    ('Goma eva', 'Dibujo y arte', r'goma eva|eva '),
    ('Témpera', 'Dibujo y arte', r'tempera'),
    ('Pincel', 'Dibujo y arte', r'pincel|brocha'),
    ('Plasticina', 'Dibujo y arte', r'plasticina|arcilla|masa modelar'),
    ('Block de dibujo', 'Dibujo y arte', r'block'),
    ('Cartulina', 'Papelería y archivo', r'cartulina'),
    ('Resma de papel', 'Papelería y archivo', r'resma|papel fotocopia'),
    ('Papel', 'Papelería y archivo', r'^papel|pliego'),
    ('Carpeta', 'Papelería y archivo', r'carpeta'),
    ('Archivador', 'Papelería y archivo', r'archivador|lomo'),
    ('Forro', 'Papelería y archivo', r'forro'),
    ('Separador', 'Papelería y archivo', r'separador'),
    ('Funda', 'Papelería y archivo', r'^fundas?\b'),
    ('Sobre', 'Papelería y archivo', r'^sobres?\b'),
    ('Notas adhesivas', 'Papelería y archivo', r'^notas? (adhesiva|autoadhesiva)|^notas?\b'),
    ('Etiquetas', 'Papelería y archivo', r'^etiqueta'),
    ('Adhesivo en barra', 'Adhesivos', r'(adhesivo|pegamento).*barra|barra.*(adhesiv|pegamento)|\bstick\b'),
    ('Pegamento líquido', 'Adhesivos', r'pegamento|cola fria|glitter glue|adhesivo(?!.*cinta)'),
    ('Cinta adhesiva', 'Adhesivos', r'^cinta|masking|dispensador cinta'),
    ('Regla', 'Geometría y medición', r'^regla'),
    ('Escuadra', 'Geometría y medición', r'escuadra'),
    ('Compás', 'Geometría y medición', r'compas'),
    ('Transportador', 'Geometría y medición', r'transportador'),
    ('Tijera', 'Geometría y medición', r'tijera'),
    ('Perforadora', 'Oficina', r'perforador'),
    ('Corchetera', 'Oficina', r'corchetera|grapadora'),
    ('Clips y corchetes', 'Oficina', r'clip|corchete|chinche|grapa'),
    ('Calculadora', 'Tecnología', r'calculadora'),
    ('Accesorio tecnológico', 'Tecnología', r'mouse|teclado|\bhub\b|adaptador|^pilas?\b|audifono|\busb\b'),
    ('Estuche', 'Mochilas y estuches', r'estuche|cartuchera'),
    ('Mochila', 'Mochilas y estuches', r'mochila'),
    ('Pizarra', 'Papelería y archivo', r'pizarra'),
]
REGLAS_C = [(a, c, re.compile(p)) for a, c, p in REGLAS]
def clasificar(n):
    for a, c, p in REGLAS_C:
        if p.search(n): return a, c
    return '', 'Otros'

def main(ruta):
    df = pd.read_excel(ruta, dtype={'Código de barras': str})
    df.columns = ['id_origen', 'ref', 'nombre_original', 'precio_con_iva', 'iva', 'codigo_barras', 'desc_woo', 'proveedor']
    df['nombre'] = df.nombre_original.map(arreglar).str.replace(r'\*+$', '', regex=True).str.strip()
    df['recodificado'] = (df.nombre != df.nombre_original.str.strip()).astype(int)
    df['norm'] = df.nombre.map(norm)
    df['norm_cls'] = df.norm.map(expandir)
    df['marca'] = df.nombre.map(marca)
    df['medida'] = df.norm.map(medida)
    df['hojas'] = df.norm.map(hojas)
    ac = df.norm_cls.map(clasificar)
    df['articulo'] = ac.str[0]; df['categoria'] = ac.str[1]
    df['es_pack'] = df.norm.str.contains(r'\b(?:set|pack|pcs|caja|x ?\d{2})\b').astype(int)
    df['precio_con_iva'] = df.precio_con_iva.round().astype(int)
    df['precio_neto'] = (df.precio_con_iva / 1.19).round().astype(int)
    df['codigo_barras'] = df.codigo_barras.fillna('').astype(str).str.replace(r'\.0$', '', regex=True)
    df['sku'] = df.ref.astype(str)

    df['incluir'] = 1; df['motivo'] = ''
    df.loc[df.categoria == 'No escolar', ['incluir', 'motivo']] = [0, 'no escolar / genérico']
    dup = df[df.incluir == 1].duplicated(['norm', 'precio_con_iva'], keep='first')
    df.loc[dup[dup].index, ['incluir', 'motivo']] = [0, 'duplicado (mismo nombre y precio)']
    d2 = df[(df.incluir == 1) & df.duplicated('norm', keep=False)]
    df.loc[d2.index, 'motivo'] = 'mismo nombre con distinto precio'
    d3 = df[(df.incluir == 1) & (df.codigo_barras != '') & df.duplicated('codigo_barras', keep=False)]
    df.loc[d3.index, 'motivo'] = (df.loc[d3.index, 'motivo'] + ' | código de barras repetido').str.strip(' |')
    df.loc[(df.incluir == 1) & (df.articulo == ''), 'motivo'] = (df.loc[(df.incluir == 1) & (df.articulo == ''), 'motivo'] + ' | sin artículo asignado').str.strip(' |')
    df.loc[(df.incluir == 1) & (df.codigo_barras == ''), 'motivo'] = (df.loc[(df.incluir == 1) & (df.codigo_barras == ''), 'motivo'] + ' | sin código de barras').str.strip(' |')

    # ---------- 5. gama dentro de grupos comparables ----------
    df['grupo'] = ''
    ok = (df.incluir == 1) & (df.articulo != '')
    df.loc[ok, 'grupo'] = (df.articulo + '|' + df.medida.fillna('') + '|' + df.hojas.fillna(0).astype(int).astype(str) + '|' + df.es_pack.astype(str))
    df['gama'] = ''; df['gama_nota'] = ''
    for g, sub in df[ok].groupby('grupo'):
        sub = sub.sort_values('precio_con_iva'); lo, hi = sub.precio_con_iva.iloc[0], sub.precio_con_iva.iloc[-1]; ratio = hi / max(lo, 1)
        if len(sub) == 1:
            df.loc[sub.index, 'gama'] = 'ECONOMICA'; df.loc[sub.index, 'gama_nota'] = 'sin equivalente'
        elif len(sub) <= 6 and 1.25 <= ratio <= 4:
            for i, r in sub.iterrows():
                df.loc[i, 'gama'] = 'PREMIUM' if r.precio_con_iva >= lo + (hi - lo) * 2 / 3 else 'ECONOMICA'
            df.loc[sub.index, 'gama_nota'] = 'propuesta por precio dentro del grupo'
        else:
            df.loc[sub.index, 'gama'] = 'ECONOMICA'
            df.loc[sub.index, 'gama_nota'] = 'grupo grande o dispar: definir gama a mano' if len(sub) > 6 or ratio > 4 else 'precios parecidos: misma gama'
    # ajustes manuales (archivo opcional ajustes_gama.csv con columnas sku,gama)
    import os
    if os.path.exists('ajustes_gama.csv'):
        aj = pd.read_csv('ajustes_gama.csv', dtype=str)
        for _, r in aj.iterrows():
            m = df.sku == r.sku
            df.loc[m, 'gama'] = r.gama; df.loc[m, 'gama_nota'] = 'ajuste manual'
    # grupos con ambas gamas = equivalencias reales Económica <-> Premium
    gm = df[ok].groupby('grupo').gama.agg(lambda s: set(s))
    con_ambas = {g for g, s_ in gm.items() if {'ECONOMICA', 'PREMIUM'} <= s_}
    df['tiene_equivalente'] = df.grupo.isin(con_ambas).astype(int)

    # ---------- stock simulado y casos de borde ----------
    df['stock_demo'] = 30
    df.loc[df.incluir == 0, 'stock_demo'] = 0
    borde = []
    for art, val in (('Regla', 1), ('Adhesivo en barra', 0)):
        c = df[ok & (df.articulo == art) & (df.gama == 'ECONOMICA')].sort_values('precio_con_iva')
        if len(c): df.loc[c.index[0], 'stock_demo'] = val; borde.append((art, c.iloc[0].sku, c.iloc[0].nombre, val))

    def mostrar(n, m):
        t = n.lower(); t = t[:1].upper() + t[1:]
        for b in MARCAS: t = re.sub(re.escape(b.lower().replace('-', ' ')), b.replace('-', ' ').title(), t, flags=re.I)
        return t
    df['nombre_mostrar'] = [mostrar(n, m) for n, m in zip(df.nombre, df.marca)]
    def art_imp(r):
        if r.articulo == '': return r.nombre_mostrar
        t = r.articulo + (f' {r.medida}' if r.medida else '') + (f' {int(r.hojas)} hojas' if pd.notna(r.hojas) and r.hojas else '') + (' (pack)' if r.es_pack else '')
        return t
    df['articulo_nombre'] = df.apply(art_imp, axis=1)
    cols = ['sku', 'nombre', 'nombre_mostrar', 'articulo_nombre', 'marca', 'categoria', 'articulo', 'medida', 'hojas', 'es_pack', 'grupo', 'gama', 'gama_nota', 'tiene_equivalente', 'precio_con_iva', 'precio_neto',
            'codigo_barras', 'stock_demo', 'incluir', 'motivo', 'recodificado', 'id_origen', 'nombre_original']
    out = df[cols]
    out.to_csv('analisis_catalogo.csv', index=False, encoding='utf-8-sig')
    # copia literal del archivo original (sin tocar ningún dato)
    pd.read_excel(ruta, dtype=str, keep_default_na=False).to_csv('catalogo_original.csv', index=False, encoding='utf-8-sig')
    # mapa propuesto: SOLO agrega lo que el sistema necesita y el archivo no trae (artículo comparable, gama, stock)
    mp = df[(df.incluir == 1) & (df.articulo != '')][['sku', 'articulo_nombre', 'gama']].copy()
    mp.columns = ['sku', 'articulo', 'gama']; mp['stock'] = ''
    for a, sk, n, v in borde: mp.loc[mp.sku == sk, 'stock'] = str(v)
    mp.to_csv('mapa_propuesto.csv', index=False, encoding='utf-8-sig')

    # ---------- reporte ----------
    inc = out[out.incluir == 1]
    L = ['# Análisis del catálogo y propuesta de artículos y gamas (el archivo original NO se modifica)', '',
         f'- Productos en el archivo original: **{len(df)}**', f'- Con caracteres corregidos: **{int(df.recodificado.sum())}**',
         f'- Marcados como no escolares, genéricos o duplicados (solo informativo: igual se importan): **{int((df.incluir == 0).sum())}**', f'- Productos analizados sin marca de exclusión: **{len(inc)}**',
         f'- Con artículo genérico asignado: **{int((inc.articulo != "").sum())}** ({(inc.articulo != "").mean():.0%})',
         f'- Con gama propuesta: **{int((inc.gama != "").sum())}**', f'- Grupos con equivalente Económica ↔ Premium: **{len(con_ambas)}**',
         f'- Incluidos que requieren revisión manual: **{int((inc.motivo != "").sum())}**', '', '## Productos por categoría (incluidos)', '']
    for k, v in inc.categoria.value_counts().items(): L.append(f'- {k}: {v}')
    L += ['', '## Artículos con más productos', '']
    for k, v in inc[inc.articulo != ''].articulo.value_counts().head(15).items(): L.append(f'- {k}: {v}')
    L += ['', '## Casos de borde sembrados para las pruebas (stock simulado)', '']
    for a, s, n, v in borde: L.append(f'- {a}: {n} (SKU {s}) → stock {v}')
    L += ['', '## Ejemplos de grupos con equivalencia Económica ↔ Premium', '']
    for g in sorted(con_ambas)[:12]:
        sub = inc[inc.grupo == g].sort_values('precio_con_iva')
        L.append(f'- **{g.split("|")[0]} {g.split("|")[1]}**: ' + ' · '.join(f'{r.gama[:3]} {r.nombre[:38]} ${r.precio_con_iva:,}'.replace(',', '.') for _, r in sub.iterrows()))
    open('reporte_limpieza.md', 'w', encoding='utf-8').write('\n'.join(L))
    print('\n'.join(L))

if __name__ == '__main__':
    main(sys.argv[1] if len(sys.argv) > 1 else 'Lista_de_productos.xlsx')
