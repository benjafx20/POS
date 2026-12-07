# Mejoras del POS · Librería Punto Aparte

Fecha: 7 de diciembre de 2026.
Este documento explica las 8 mejoras nuevas del POS. Para cada una se indica **para qué sirve**, **cómo se usa** y **cómo se implementó**. Al final están los pasos para publicarlas.

> **Importante antes de publicar:** hay una migración nueva de base de datos (`0012_mejoras_pos.sql`). **Hay que aplicarla antes de subir el código.** Si se sube el código primero, el cobro falla porque guarda el cliente en una columna que todavía no existe. Ver «Cómo publicar» al final.

## Resumen

| # | Mejora | Dónde está | Quién la usa |
|---|---|---|---|
| 1 | Venta en espera | Caja → botón «Poner en espera» | Todo el personal |
| 2 | Inicio con gráficos | Inicio (ícono de la casa) | Administración |
| 3 | Apertura de caja y arqueo | Caja (aviso arriba) y Reportes → Cierre de Caja | Apertura: todo el personal. Arqueo: administración |
| 4 | Clientes | Caja → «Cliente (opcional)» y nuevo ícono «Clientes» | Caja busca y crea. Administración edita y ve las compras |
| 5 | Devolución parcial | Historial de Ventas → «Devolver» | Administración, o caja con clave de un administrador |
| 6 | Sugerencia de reposición | Inventario → Reposición | Administración |
| 7 | Etiquetas de precio con código de barras | Inventario → Etiquetas de precio | Administración |
| 8 | Fotos de producto | Inventario → Productos → «Foto» | Subir: administración. Ver: todos (en la búsqueda de la caja) |

---

## 1. Venta en espera

**Para qué sirve.** En temporada escolar es común que un apoderado esté armando una compra grande y le falte algo, o que vaya a buscar la lista al auto. Con esta mejora el cajero deja esa venta «en pausa», atiende a los que siguen en la fila y después la retoma tal cual estaba, sin volver a escanear nada.

**Cómo se usa.**
1. Con productos en el carrito, pulsa **«Poner en espera»** (arriba del carrito, al lado de «Vaciar»).
2. El carrito queda vacío y arriba de la caja aparece el recuadro amarillo **«Ventas en espera»**, con la hora, las unidades, el cliente (si tenía) y el total.
3. La pantalla del cliente muestra «Su compra está en espera».
4. Para seguir, pulsa **«Retomar»**. Si en ese momento hay otra venta en el carrito, el POS la pone en espera automáticamente antes de retomar la anterior, así no se pierde ninguna.
5. **«Descartar»** borra la venta en espera. No se cobró nada, así que no afecta el stock.

Se pueden tener hasta 10 ventas en espera por usuario.

**Cómo se implementó.**
- Archivo: `public/app.js`, sección «1. Venta en espera».
- La venta en espera se guarda en el navegador (`localStorage`), separada por usuario. Guarda los productos, las cantidades, los descuentos, el ticket del analizador y el cliente.
- **No reserva stock.** Al retomarla, el POS vuelve a cotizar con los precios y el stock del momento, igual que con cualquier carrito. Si mientras tanto alguien compró el último cuaderno, el POS lo avisa antes de cobrar.
- Al ponerla en espera se envía el estado `pausada` a la pantalla del cliente, que ya existía en `src/display.js`.
- Límite: como se guarda en el navegador, una venta en espera solo se puede retomar en el mismo computador y con el mismo usuario.

---

## 2. Inicio con gráficos

**Para qué sirve.** Al entrar, la administración ve de un vistazo cómo va la semana, qué se está vendiendo más y qué hay que reponer, sin abrir los reportes.

**Cómo se usa.** Entra a **Inicio** (ícono de la casa). Debajo de las tarjetas hay tres recuadros nuevos:
- **Ventas de los últimos 7 días:** un gráfico de barras con el monto de cada día y el total de la semana. Al pasar el mouse sobre una barra se ve el detalle.
- **Más vendidos (7 días):** los 5 productos con más unidades vendidas.
- **Stock bajo:** los productos en o bajo su stock mínimo (en rojo los agotados), con un acceso directo a **«Ver reposición»**.

**Cómo se implementó.**
- Archivo: `public/app.js`, función `loadHomeCharts`, y los estilos `.home-charts` y `.bar-chart` en `public/styles.css`.
- No se creó nada nuevo en el servidor. Usa el reporte de ventas que ya existía (`GET /api/reports/sales?desde=…&hasta=…`), que entrega `per_day`, `top_products` y `low_stock`.
- El gráfico se dibuja con HTML y CSS, sin librerías externas, así que carga rápido y no tiene costo.

---

## 3. Apertura de caja con fondo inicial y arqueo

**Para qué sirve.** Antes solo existía el cierre de caja, que sumaba lo vendido. Ahora se registra con cuánto dinero parte la caja (el sencillo para dar vuelto) y, al cerrar, el POS calcula cuánto efectivo **debería** haber y lo compara con lo que **se contó**. Así se detectan faltantes o sobrantes el mismo día.

**Cómo se usa.**
1. **Al abrir el local:** en la Caja aparece un aviso amarillo, «La caja de hoy todavía no está abierta». Pulsa **«Abrir caja»**, escribe el fondo inicial (por ejemplo, $20.000) y una nota si quieres. El aviso queda verde.
   - El cajero puede abrir la caja, pero solo una vez al día. Si hay que corregir el monto, lo hace un administrador con **«Corregir fondo»**.
2. **Al cerrar:** en **Reportes → Cierre de Caja**, elige el día, cuenta el efectivo de la caja y escríbelo en **«Efectivo contado en caja»**. Luego pulsa **«Registrar cierre»**.
3. Arriba del cierre aparece **«Caja y arqueo»**, con estos datos:
   - fondo inicial;
   - efectivo de las ventas;
   - devoluciones (y cuánto se devolvió en efectivo);
   - **efectivo esperado** = fondo inicial + efectivo de ventas − devoluciones pagadas en efectivo;
   - efectivo contado y diferencia («Cuadra exacto», «Sobran $…» o «Faltan $…»).

**Cómo se implementó.**
- Base de datos (migración `0012`): tabla `cash_openings` (una fila por día con el fondo inicial) y tabla `cash_counts` (cada arqueo, con lo esperado, lo contado y la diferencia).
- Servidor (`src/extras.js`):
  - `GET /api/cash/status`: estado de la caja del día. A la caja solo le dice si hay apertura; los montos los ve la administración.
  - `POST /api/cash/open`: registra la apertura.
  - `POST /api/cash/count`: registra un arqueo.
- El cierre existente (`POST /api/reports/close`, en `src/reports.js`) ahora agrega el bloque `caja` y, si se envía `efectivo_contado`, guarda el arqueo.
- Todo queda en **Auditoría**: `apertura_caja`, `apertura_caja_corregida`, `arqueo_caja` y `cierre_caja` (que ahora incluye fondo, devoluciones, esperado, contado y diferencia).
- El efectivo de ventas se calcula con lo **cobrado** en efectivo (`sale_payments.amount_clp`), no con lo **recibido**. El vuelto ya está descontado.

---

## 4. Clientes

**Para qué sirve.**
- **Facturas más rápidas:** si el cliente ya está guardado con su RUT, razón social, giro y dirección, al elegirlo esos datos se completan solos en «Factura».
- **Historial por cliente:** permite ver qué compró cada colegio, empresa o apoderado y cuánto ha gastado. Sirve para la temporada escolar y para atender pedidos recurrentes.

**Cómo se usa.**
- **En la caja:** en el carrito está el campo **«Cliente (opcional)»**.
  - Escribe el nombre, RUT o correo y elige al cliente de la lista.
  - Si no existe, pulsa **«Nuevo»**, completa los datos y guarda. Queda elegido para la venta.
  - El RUT se valida al escribirlo (✓ válido / ✗ dígito verificador incorrecto).
  - Si el cliente tiene datos de factura, al elegir **Factura** ya están puestos.
  - **«Quitar»** deja la venta sin cliente.
  - El comprobante muestra «Cliente: …».
- **En administración:** con el ícono nuevo **«Clientes»** (dos personas) se ve la lista con el número de compras, el total gastado y la última compra. Ahí también se puede:
  - **«Compras»:** ver los productos que más compra y todas sus ventas.
  - **«Editar»:** corregir datos o desactivar un cliente. Un cliente desactivado no aparece en la caja, pero conserva su historial.

**Cómo se implementó.**
- Base de datos (migración `0012`):
  - Tabla `customers`. El RUT es único y se guarda normalizado (`12345678-5`).
  - Columna nueva `sales.customer_id`. Las ventas antiguas quedan sin cliente.
- Servidor (`src/extras.js`):
  - `GET /api/customers?q=`: buscar (todo el personal).
  - `POST /api/customers`: crear (todo el personal, para poder registrarlo desde la caja).
  - `PATCH /api/customers/:id`: editar (solo administración).
  - `GET /api/customers/:id`: compras del cliente (solo administración).
- El cobro (`POST /api/sales`, en `src/worker.js`) acepta `cliente_id`. Comprueba que el cliente existe y está activo, y lo guarda en la venta. El RUT usa la misma validación de módulo 11 que la factura (`src/documents.js`).
- Auditoría: `cliente_creado` y `cliente_editado`.

---

## 5. Devolución parcial

**Para qué sirve.** Antes, si un cliente devolvía **un** cuaderno de una compra de diez productos, la única opción era anular la venta completa y volver a cobrar el resto. Ahora se devuelve solo lo necesario. El producto vuelve al stock, el reembolso queda registrado y la venta original se mantiene.

**Cómo se usa.**
1. En **Historial de Ventas**, junto a la venta, pulsa **«Devolver»**.
2. Aparece la lista de productos de esa venta con lo vendido y lo ya devuelto. En «Devolver» escribe cuántas unidades devuelve el cliente.
3. El POS calcula el **total a reembolsar**. Si la venta tuvo descuento, se devuelve lo que realmente se pagó por esas unidades.
4. Elige cómo se reembolsa (efectivo, reversa de tarjeta o transferencia) y escribe el motivo.
5. Si eres cajero/a, pide a un administrador que escriba su usuario y clave (igual que para anular).
6. Pulsa **«Registrar devolución»**.

Además:
- El comprobante de la venta muestra «Devoluciones registradas: $… · Neto $…».
- En **Reportes → Ventas** hay una tarjeta nueva, «Devoluciones», con el total devuelto del período y el neto.
- En el **Cierre de Caja**, las devoluciones en efectivo se restan del efectivo esperado.

**Cómo se implementó.**
- Base de datos (migración `0012`): tablas `sale_returns` (cada devolución: venta, quién, quién autorizó, motivo, medio y total) y `sale_return_items` (productos y unidades).
- **Protecciones en la propia base de datos:**
  - un trigger impide devolver más unidades de las vendidas, aunque dos personas registren devoluciones al mismo tiempo;
  - no se puede devolver de una venta anulada;
  - otro trigger impide **anular completa** una venta que ya tiene devoluciones, para no devolver el stock dos veces.
- Servidor (`src/extras.js`):
  - `GET /api/sales/:id/returns`: estado de la venta.
  - `POST /api/sales/:id/returns`: registra la devolución. Todo se guarda junto: la devolución, sus productos y el stock repuesto.
  - Cada producto devuelto suma stock con una fila en el historial de stock del producto («Devolución venta N: motivo»).
  - Si se reintenta con el mismo identificador, no se duplica.
- **Cálculo del monto:** es proporcional al total de la línea, con redondeo acumulado. Si de 3 unidades se devuelven 2 y después 1, la suma da exactamente lo que se pagó por las 3. Esto está cubierto por una prueba automática.
- Permisos: igual que la anulación. La administración lo hace directo. La caja solo ve sus ventas del día y necesita la clave de un administrador.
- Auditoría: `devolucion_parcial`, con los productos, los montos, el medio y quién autorizó.
- **No mueve dinero real:** el POS registra que hay que devolver $X por el medio elegido. La reversa de tarjeta se hace en el terminal del banco, como siempre.

---

## 6. Sugerencia de reposición

**Para qué sirve.** Arma la lista de compras para los proveedores: qué productos están en o bajo el mínimo, cuántas unidades pedir y cuánto costaría, separado por proveedor y listo para exportar a Excel y mandar.

**Cómo se usa.**
1. Ve a **Inventario → Reposición**.
2. Aparece una tabla por proveedor con SKU, producto, stock, mínimo, unidades vendidas en los últimos días, **cuánto pedir** y el costo estimado.
3. En «Ventas a considerar» puedes elegir 7, 30 o 90 días.
4. Pulsa **«Exportar Excel»** para descargar un archivo con dos hojas: «Por proveedor» (resumen) y «Detalle».

**Regla de «Pedir»:** se pide lo necesario para llegar al **doble del stock mínimo**, o a lo vendido en el período si fue más (siempre al menos 1 unidad).
Por ejemplo, con mínimo 6, stock 5 y 3 vendidos en 30 días, se piden 7 unidades para llegar a 12.

**Cómo se implementó.**
- Servidor (`src/extras.js`):
  - `GET /api/restock?dias=30`: devuelve los productos agrupados por proveedor.
  - `GET /api/restock/export.xlsx`: el Excel, generado dentro del Worker con el mismo generador que ya usaban los reportes (`src/export-formats.js`).
- Usa los campos que ya existían: `stock`, `minimum_stock`, `supplier_id` y `cost_price_clp`. Los productos sin costo verificado se muestran como «sin costo» y no se suman al costo estimado.
- Solo administración. No hay migración para esta mejora.
- Para que funcione bien, cada producto debe tener su stock mínimo y su proveedor cargados en Catálogo.

---

## 7. Etiquetas de precio con código de barras

**Para qué sirve.** Imprime las etiquetas de góndola o de producto con el nombre, el precio y un código de barras que el lector de la caja puede escanear. Sirve para productos sin código de fábrica y para actualizar etiquetas después de un cambio de precio.

**Cómo se usa.**
1. Ve a **Inventario → Etiquetas de precio**.
2. Busca un producto y pulsa **«Agregar»**. Repite con todos los que necesites.
3. En la tabla «Etiquetas a imprimir», ajusta cuántas **copias** quieres de cada uno.
4. Elige el tamaño: **Normal** (3 por fila) o **Pequeña** (4 por fila).
5. Pulsa **«Imprimir etiquetas»**. Se abre una hoja A4 lista para imprimir, en papel normal o adhesivo, y se recortan por la línea punteada.

Si el navegador bloquea la ventana, permite las ventanas emergentes para el sitio del POS.

**Cómo se implementó.**
- Todo ocurre en el navegador (`public/app.js`, sección «7. Etiquetas»). No hay rutas nuevas ni migración.
- El código de barras es **Code 128 (juego B)** y se dibuja en SVG, sin librerías. Codifica el **código de barras** del producto o, si no tiene, su **SKU**. Lo genera la función `code128Svg`: carácter de inicio, datos, dígito de control módulo 103 y carácter de fin.
- Al escanearlo, el lector escribe ese mismo código en el buscador de la caja, que ya encuentra productos por código de barras o SKU.
- Revisé automáticamente que la tabla de barras cumpla las reglas del estándar: 107 símbolos distintos de 11 módulos cada uno y el de fin de 13. **No lo probé con un lector físico:** conviene imprimir una etiqueta y escanearla antes de imprimir muchas.

---

## 8. Fotos de producto

**Para qué sirve.** La foto aparece junto al producto en la búsqueda de la caja, así el cajero confirma que es el producto correcto (por ejemplo, entre varios cuadernos parecidos) y se equivoca menos.

**Cómo se usa.**
1. Ve a **Inventario → Productos** y busca el producto.
2. Pulsa **«Foto»** y elige una imagen JPG, PNG o WEBP de hasta 2 MB.
3. La foto aparece en la lista y en los resultados de búsqueda de la caja.
4. Con **«Cambiar foto»** se reemplaza y con **«Quitar foto»** se borra.

**Cómo se implementó.**
- Base de datos (migración `0012`): columna nueva `products.image_key`.
- Las fotos se guardan en el mismo **R2** de las promociones (`punto-aparte-pos-media`) y se muestran por la ruta `/media/…` que ya existía.
- Servidor (`src/extras.js`): `PUT /api/products/:id/image` sube la foto y `DELETE /api/products/:id/image` la borra (solo administración). Al cambiar la foto se borra la anterior de R2.
- Se ajustó la limpieza de «archivos huérfanos» de promociones (`src/promotions.js`) para que **no borre** las fotos de productos.
- La búsqueda de productos (`src/catalog.js`) ahora incluye `image_key`.
- Auditoría: `foto_producto`.
- Requiere R2 activo, como ya está en `wrangler.toml`. Sin R2, el POS responde que no se pueden guardar fotos y todo lo demás sigue funcionando.
- **Costo:** cada foto pesa como máximo 2 MB. Con mil productos son menos de 2 GB, dentro de los 10 GB gratis de R2.

---

## Archivos que cambiaron

| Archivo | Tipo | Qué tiene |
|---|---|---|
| `cloudflare/migrations/0012_mejoras_pos.sql` | **nuevo** | Tablas de clientes, apertura y arqueo, y devoluciones; columnas `sales.customer_id` y `products.image_key`; triggers de protección |
| `cloudflare/src/extras.js` | **nuevo** | Rutas de clientes, caja, devoluciones, reposición y fotos |
| `cloudflare/src/worker.js` | modificado | Conecta las rutas nuevas; el cobro guarda el cliente; el comprobante trae el cliente y lo devuelto; anular se bloquea si hay devoluciones |
| `cloudflare/src/reports.js` | modificado | El cierre de caja incluye apertura, devoluciones y arqueo; el reporte de ventas incluye devoluciones |
| `cloudflare/src/catalog.js` | modificado | La búsqueda de productos trae la foto |
| `cloudflare/src/promotions.js` | modificado | La limpieza de R2 respeta las fotos de productos |
| `cloudflare/public/index.html` | modificado | Pantallas y ventanas nuevas |
| `cloudflare/public/app.js` | modificado | Lógica de las 8 mejoras (al final del archivo, una sección por mejora) |
| `cloudflare/public/styles.css` | modificado | Estilos de las 8 mejoras |
| `cloudflare/tests/mejoras.test.js` | **nuevo** | 6 pruebas: clientes, apertura y arqueo, devoluciones (incluida la autorización) y reposición |

**Pruebas:** `npm ci` y luego `node --test` dentro de `cloudflare`: **109 de 109** pasan. La prueba de esquema en Python también pasa. Además, probé los flujos en Chromium sin interfaz con el Worker real sobre SQLite, sin errores de JavaScript:
- abrir caja;
- venta con cliente nuevo, ponerla en espera, retomarla y cobrarla;
- devolución parcial;
- Inicio con gráficos;
- cierre con arqueo;
- reposición, etiquetas y clientes.

---

## Cómo publicar (en este orden)

Desde la carpeta `cloudflare` del POS, en la terminal de VS Code:

```
npm ci
npx wrangler d1 export punto-aparte-pos --remote --output respaldo-antes-mejoras.sql
npx wrangler d1 migrations apply punto-aparte-pos --remote
```

1. El primer comando instala las dependencias.
2. El segundo es un **respaldo** de la base, recomendado.
3. El tercero aplica la **migración 0012**. Solo agrega tablas y columnas: las ventas y productos existentes no cambian. Si ya estaban aplicadas las migraciones anteriores, solo aplica la 0012.

Después, sube el código con `git push origin main`, que publica solo en Cloudflare, o con `npx wrangler deploy`.

**¿Por qué en ese orden?** El código nuevo guarda el cliente en `sales.customer_id`. Si se publica antes de la migración, **el cobro falla** hasta que se aplique. En el orden inverso no hay problema.
