# POS alternativo para Cloudflare (primer corte)

Esta carpeta contiene una implementación independiente con Cloudflare Workers, D1 y una interfaz estática. **No sustituye ni modifica la aplicación Django**, no sincroniza datos y no representa una migración completa del POS. La base no contiene catálogo ni stock de inicio; es necesario cargarlos explícitamente desde una fuente real revisada.

## Alcance implementado

- Navegación por secciones para administración: Caja, Catálogo, Productos, Inventario, Descuentos, Personal y Reportes. Reportes separa ventas, inventario, cierre y auditoría en vistas internas. El rol de caja solo muestra Caja; los módulos administrativos requieren iniciar sesión como `admin`. Los flujos secundarios se despliegan desde una fila completa pulsable. La guía rápida aparece en la primera visita, antes del inicio de sesión, y se puede reabrir desde el acceso o el encabezado. La interfaz usa una presentación azul marino y roja sin aviso global de pruebas; la sección Inventario mantiene un aviso de catálogo y existencias de demostración. En móvil el menú se envuelve y las tablas de reportes desplazan su propio contenedor. Esta navegación organiza el POS Cloudflare y no implica paridad visual completa con Django.
- Sesión de personal con usuarios `admin` o `cashier`, contraseñas con mínimo ocho caracteres, mayúscula, minúscula, número y símbolo, almacenadas con PBKDF2-SHA-256 encadenado en cuatro etapas de 100.000 iteraciones (límite de Workers). Los bearer tokens aleatorios se guardan como hash y expiran en ocho horas. El login limita a cinco solicitudes por usuario/IP en 15 minutos mediante contadores D1; los dos roles pueden usar las funciones de caja de este corte.
- Búsqueda de productos activos por nombre, SKU o código de barras.
- Carrito y cotización con precios del catálogo D1. La cotización/importación no reserva ni modifica stock.
- Importación de un ticket pendiente mediante llamada Worker→analizador con `Authorization: Bearer …`. El navegador no recibe el token. Del analizador solo se aceptan SKU/código de barras y cantidades; el POS resuelve sus propios productos, precios y stock.
- Reglas activas generales, por categoría o por marca. Para cada línea se aplica como máximo la primera regla automática coincidente, ordenada por porcentaje descendente e ID; luego puede aplicarse una regla general o un descuento manual de administración. Los productos excluidos no reciben ninguno de esos descuentos. Las reglas no tienen fechas de vigencia en el modelo fuente: se activan/desactivan.
- Cotización en servidor con redondeo CLP `ROUND_HALF_UP`, reparto proporcional por mayores restos y desempate determinista por ID de producto. Los precios del catálogo se consideran IVA incluido al 19%, como en la regla Django actual (provisional y sujeto a confirmación). Se guarda el detalle de descuentos e IVA en la venta.
- Pagos en efectivo, tarjeta (tipo opcional débito/crédito/prepago y autorización de hasta 30 caracteres) y transferencia, incluidos pagos divididos. El efectivo cubre el saldo; se guarda lo recibido y el vuelto. Cada monto debe ser entero positivo de hasta $999.999.999. Una venta de total cero permite cero pagos.
- Cobro en una transacción D1: las líneas toman el precio vigente de D1 al insertarse, los triggers validan productos, totales, pagos y stock, y descuentan existencias. Los snapshots de descuento/IVA/pago y los movimientos de stock se confirman juntos; cualquier fallo revierte la operación. Las reglas se versionan para rechazar una venta si cambian durante el cobro.
- Clave idempotente por solicitud y código de ticket único. Una venta repetida con la misma clave devuelve el comprobante existente; un ticket ya vendido no puede originar otra venta.
- Aviso al analizador después del commit local. Si falla, la venta permanece registrada con aviso pendiente y se puede reintentar; el Worker considera confirmado solo `PAGADA` con el mismo `venta_id`.
- Historial reciente y comprobante básico con productos, cantidades, precios unitarios, total y estado del aviso.
- El comprobante incluye subtotales, descuentos por línea, IVA, medios/montos de pago, autorización de tarjeta y vuelto.
- Historial y detalle del comprobante con visibilidad por rol: administración ve todas las ventas; caja ve sus ventas del día calendario de Santiago. Los identificadores de ventas ajenas no son accesibles desde historial, detalle ni reintento de aviso.
- Administración de cuentas de personal: crear, editar nombre/rol, activar/desactivar, restablecer contraseña, cambiar la contraseña propia y eliminar cuentas sin ventas ni historial asociado. No se puede desactivar ni degradar al único administrador activo; eliminar cuentas con referencias está bloqueado por las claves foráneas. Al desactivar o restablecer una cuenta se revocan sus sesiones. El usuario no se puede renombrar y no puede desactivarse a sí mismo. Los inicios de sesión, cierres de sesión, cambios de personal, mermas, cambios de precio, anulaciones y cierres de caja se registran en la auditoría D1.
- Anulación de venta completa con motivo obligatorio, usuario y fecha conservados en el comprobante, movimiento de stock por cada línea y un evento `venta_anulada` de auditoría local de mejor esfuerzo. Administración puede anular directamente; caja requiere credenciales de un administrador activo. Una operación única en D1 impide anulaciones duplicadas y la restauración repetida de stock. La autorización se valida otra vez dentro de la transacción.
- La anulación conserva venta, líneas y pagos, y no comunica un reembolso al adquirente ni revierte el estado PAGADA en el analizador. La búsqueda de caja no muestra historial ajeno; si caja tiene el ID de otra venta, el endpoint de anulación sigue el flujo Django y exige credenciales administrativas.
- Reporte de ventas solo para administración: período y vendedor filtrables, resumen de ventas completadas, anuladas por separado, ventas por día/vendedor/medio, top de productos, stock bajo y listado paginado que conserva las anuladas. Las secciones de detalle se expanden bajo demanda; si el rango no tiene ventas, se muestra un estado vacío claro en lugar de métricas y tablas sin información. Totales de pagos y unidades consideran solo ventas completadas; las anuladas siguen visibles para trazabilidad.
- Reporte de inventario solo para administración: indicadores globales del inventario activo, filtros de categoría/estado en la tabla, CSV con `;` y salida de impresión. Los costos `NULL` se muestran como no verificados y no se tratan como cero; la valorización a costo se identifica como parcial cuando corresponda.
- Cierre diario solo para administración: calcula ventas/unidades/ticket promedio, medios, vendedores y anulaciones para un día de Santiago, y registra el evento `cierre_caja` en la auditoría D1. Si no hubo movimientos, muestra un estado vacío indicando que se puede registrar el cierre. No crea una entidad de cierre persistente ni impide registrar otra vez el mismo día, como en Django.
- Exportación compatible con Workers Free: la tabla de inventario se descarga como CSV; los datos que en Django van en las hojas Resumen/Ventas/Detalle/Productos se entregan en cuatro CSV separados. El informe de ventas tiene además una vista imprimible con todas sus secciones que el navegador puede “Guardar como PDF”. Esto no es un archivo XLSX/PDF generado por el Worker y no conserva estilos/macros del libro original. El CSV usa `;`, BOM UTF-8 y protege celdas que podrían interpretarse como fórmulas.
- Administración de productos: SKU, código de barras, nombre, descripción, categoría, marca, proveedor, costo, precio de venta en CLP enteros, stock actual, stock mínimo y estado activo. Búsqueda de caja por nombre/SKU/código; la lista administrativa pide al menos dos caracteres para evitar cargar el catálogo completo, y editar un producto abre su formulario. Los formularios de uso ocasional se muestran bajo demanda. El borrado de producto es lógico para conservar ventas e historial.
- Gestión básica de nombres de categorías, marcas y proveedores, con edición y activación/desactivación.
- Ajuste explícito de stock desde la ficha de producto, con motivo obligatorio; precio y stock guardan historial por usuario. El descuento por cada venta también genera movimiento de stock.
- Registro de mermas para personal de caja y administración: requiere producto activo, cantidad, motivo y observación. El stock se descuenta solo si alcanza; el ajuste, el registro de merma y el evento de auditoría se escriben en un lote D1 atómico. La clave UUID del formulario impide duplicar un descuento si el cliente reintenta la misma solicitud.
- Importación de catálogo en dos pasos: previsualización y confirmación de un CSV cargado manualmente. El CSV exige SKU o código de barras, nombre, costo/precio, `current_stock`, `minimum_stock` y `active` en cada fila; categoría, marca y proveedor deben existir previamente. El operador debe confirmar una referencia de fuente/conteo verificada y marcar la casilla de validación. La vista previa expira a los 15 minutos, acepta hasta 100 filas y nunca cambia datos hasta aplicar la frase exacta de confirmación.

El contrato usado es el existente: `GET /api/integracion/ordenes/{codigo}/` y `POST /api/integracion/ordenes/{codigo}/vendida/` con `{"venta_id": ...}`. Una venta local no depende de la disponibilidad del analizador para conservar el cobro ya confirmado; el estado pendiente permite reintentar el aviso.

## Rutas disponibles

| Método | Ruta | Uso |
| --- | --- | --- |
| `GET` | `/api/health` | Comprobación básica del Worker |
| `GET` | `/customer-screen.html` | Pantalla del cliente: solo el archivo estático (sin datos), por eso es público; los datos exigen sesión |
| `GET` (WebSocket) | `/api/display/ws` | Estado en vivo de la pantalla. **Exige sesión** (`admin` o `cashier`): el token viaja como subprotocolo `pos-display, <token>` |
| `POST` | `/api/display/state` | Publica el estado de la pantalla (`reposo`, `carrito`, `pausada`, `gracias`). Requiere rol `admin` o `cashier` |
| `GET` | `/api/promotions` | Devuelve una lista vacía con sesión; en el despliegue gratuito sin R2 no hay carga de promociones |
| `/api/promotions/admin/*` | — | Desactivado sin R2 (503); el panel no ofrece carga de imágenes/videos |
| `POST` | `/api/auth/login` | Iniciar sesión |
| `GET` | `/api/auth/me` | Consultar la sesión autenticada |
| `POST` | `/api/auth/logout` | Cerrar sesión |
| `POST` | `/api/auth/password` | Cambiar contraseña propia (admin; requiere contraseña actual) |
| `GET/POST` | `/api/staff` | Listar y crear personal (admin) |
| `PATCH/DELETE` | `/api/staff/{id}` | Editar nombre/rol o eliminar una cuenta sin historial referenciado (admin) |
| `POST` | `/api/staff/{id}/toggle-active` | Activar/desactivar cuenta y revocar sesiones al desactivar (admin) |
| `POST` | `/api/staff/{id}/reset-password` | Restablecer contraseña y revocar sesiones (admin) |
| `GET` | `/api/products?q=…` | Búsqueda de caja; admin puede listar/filtrar productos |
| `POST` | `/api/products` | Crear producto (admin; stock inicial explícito y motivo obligatorio) |
| `GET` | `/api/products/{id}` | Ficha completa (admin) |
| `PATCH` | `/api/products/{id}` | Editar producto; cambios de stock/precio requieren motivo (admin) |
| `DELETE` | `/api/products/{id}` | Desactivar, no borrar el historial (admin) |
| `GET` | `/api/products/{id}/stock-history` | Movimientos de stock (admin) |
| `GET` | `/api/products/{id}/price-history` | Cambios de costo/precio (admin) |
| `GET/POST` | `/api/categories`, `/api/brands`, `/api/suppliers` | Listar y crear valores de catálogo |
| `PATCH/DELETE` | `/api/categories/{id}`, `/api/brands/{id}`, `/api/suppliers/{id}` | Renombrar, activar o desactivar (admin) |
| `POST` | `/api/catalog/import/preview` | Validar y guardar vista previa; no aplica el CSV |
| `POST` | `/api/catalog/import/{id}/apply` | Aplicar vista previa solo tras confirmación exacta (admin) |
| `POST` | `/api/inventory/write-offs` | Registrar merma con `request_id`, `product_id`, `quantity`, `reason` y `observation`; disponible para personal autenticado |
| `POST` | `/api/integracion/stock` | Consultar por SKU/código de barras el stock y estado actuales para el analizador; requiere el token de integración |
| `GET` | `/api/discount-rules` | Listar reglas generales activas para caja; admin ve todas |
| `POST` | `/api/discount-rules` | Crear regla general, por categoría o marca (admin) |
| `PATCH` | `/api/discount-rules/{id}` | Editar regla; `active` permite activarla/desactivarla (admin) |
| `DELETE` | `/api/discount-rules/{id}` | Desactivar regla sin borrar su historial (admin) |
| `GET` | `/api/tickets/{codigo}` | Importar/cotizar ticket pendiente |
| `POST` | `/api/sales/quote` | Cotizar `items` con `descuento_pct`, `descuento_monto`, `descuento_general_id` y/o `sin_descuento_ids` opcionales |
| `POST` | `/api/sales` | Cobrar; requiere `request_id`, `items`, `pagos` y opcionalmente `ticket_code` y campos de descuento |
| `GET` | `/api/sales?limit=30` | Historial |
| `GET` | `/api/sales/{id}` | Comprobante |
| `POST` | `/api/sales/{id}/notify` | Reintentar aviso al analizador |
| `POST` | `/api/sales/{id}/void` | Anular venta completa con `motivo_predefinido` y `motivo`; admin directo o caja con `admin_usuario` y `admin_password` |
| `GET` | `/api/reports/sales?desde=…&hasta=…&vendedor=…&page=…` | Indicadores, series, anulaciones separadas y detalle paginado (admin) |
| `GET` | `/api/reports/sales/export.csv?conjunto=summary` | Exportar resumen del período como CSV (admin) |
| `GET` | `/api/reports/sales/export.csv?conjunto=sales` | Exportar ventas; usar `details` o `products` para los otros conjuntos CSV (admin) |
| `GET` | `/api/reports/sales/print?desde=…&hasta=…&vendedor=…` | Informe HTML completo imprimible / Guardar como PDF en navegador (admin) |
| `GET` | `/api/reports/inventory?categoria=…&estado=todos%7Cbajo%7Cagotado` | Indicadores globales y tabla filtrada de inventario activo (admin) |
| `GET` | `/api/reports/inventory/export.csv?categoria=…&estado=…` | Exportar tabla de inventario como CSV (admin) |
| `POST` | `/api/reports/close` | Calcular y auditar cierre del día `{ "dia":"YYYY-MM-DD" }` (admin) |
| `GET` | `/api/audit?tipo=…&usuario=…&fecha_desde=…&fecha_hasta=…&page=…` | Consultar eventos auditados con filtros y paginación (admin) |

El motivo de anulación es obligatorio; la interfaz requiere categoría (`Error de cobro`, `Devolución cliente`, `Producto defectuoso` u `Otro`) y detalle. Caja debe enviar sus credenciales administrativas solo en el cuerpo HTTPS de la solicitud; no se guardan en la auditoría. La anulación no admite devolución parcial ni reembolso de pagos.

Las reglas se crean con `{"name":"Temporada","percentage":10,"scope":"GENERAL"}`, `scope:"CATEGORY"` más `category_id`, o `scope:"BRAND"` más `brand_id`. Porcentaje permitido: 1–100 con hasta dos decimales. Caja puede seleccionar reglas generales activas; las reglas de categoría/marca se aplican automáticamente. Solo administración puede enviar descuentos manuales.

El cobro recibe pagos con el formato POS actual: `{"pagos":[{"medio":"tarjeta","monto":4000,"tipo_tarjeta":"debito","codigo_autorizacion":"0099"},{"medio":"efectivo","monto":6000}]}`. El efectivo representa lo entregado y cubre el saldo tras los pagos no-efectivo; el comprobante registra monto aplicado y vuelto. No se conectan terminales bancarios ni se verifica la autorización con el adquirente.

Los reportes y cierres usan días calendario de `America/Santiago`, con límites UTC DST-aware; las fechas/horas de CSV y de impresión se presentan también en hora de Santiago. El reporte de ventas usa el mes local hasta hoy como valor por defecto; si `desde` supera `hasta`, intercambia las fechas. Totales y medios de pago excluyen las anuladas, que sí aparecen en el historial y en los CSV de ventas/detalle. El filtro de vendedor afecta el reporte de ventas, pero no los indicadores ni la tabla del reporte de inventario; esos indicadores siempre abarcan todos los productos activos, igual que Django.

Workers Free no tiene el runtime Python ni las dependencias de Django `openpyxl`/`reportlab` del XLSX/PDF originales. Para no etiquetar un formato más débil como si fuera el original, el Worker no devuelve archivos `.xlsx` ni `.pdf`: los CSV separados contienen las cuatro secciones del libro, y `/print` devuelve HTML completo para imprimir/guardar desde el navegador. Los reportes de ventas aceptan hasta 366 días; una exportación de ventas o líneas admite hasta 5.000 filas; inventario/productos agregados hasta 10.000 filas. Superar estos límites devuelve un error y exige reducir el período/filtro. El CSV de inventario conserva el total global de inventario activo aunque la tabla esté filtrada. Si hay costos sin verificar, el valor de costo es parcial y se informa el conteo/unidades desconocidas.

Las rutas no enumeradas no están implementadas. Esta app tampoco hace el procesamiento de fotos/listas: eso sigue siendo responsabilidad exclusiva del analizador. La validación de contraseñas exige longitud mínima y mezcla de caracteres, además de rechazar claves similares al usuario o nombre; aún no replica la lista completa de contraseñas comunes de Django.

La previsualización de importación requiere `{"csv":"…","source_reference":"…","stock_verified":true}`. La aplicación requiere `{"confirmation":"APLICAR {id}"}`. La comprobación de la fuente es una declaración explícita del operador: el sistema no valida documentos externos ni conoce si un conteo es correcto.

El CSV debe tener exactamente estos encabezados, separados por comas:

```csv
sku,barcode,category,brand,supplier,name,description,cost_price_clp,sale_price_clp,current_stock,minimum_stock,active
LIB-1,780000000001,,Editorial,Distribuidora Uno,Libro,"Descripción opcional",4500,7990,12,2,true
```

La fila es solo formato ilustrativo; no es una semilla ni debe usarse como dato real. Cada fila debe indicar un stock verificado incluso al actualizar un producto. Si el catálogo o stock cambia después de la vista previa, la aplicación se rechaza completamente y debe generarse otra. No se admiten XLS/XLSX ni se consultan automáticamente archivos, bases de datos u hojas de cálculo existentes.

## Pantalla del cliente (despliegue gratuito)

**Qué hace.** La caja publica el estado de la venta en curso y la pantalla del cliente (`/customer-screen.html`) lo muestra por WebSocket. En reposo muestra el diseño fijo de bienvenida; no requiere R2.

| Estado | Cuándo se envía | Qué ve el cliente |
|---|---|---|
| `reposo` | Carrito vacío o sin sesión de venta | Mensaje fijo de bienvenida |
| `carrito` | Cada cambio del carrito, ya cotizado por el servidor | Productos, descuentos, neto, IVA y total |
| `pausada` | Venta en pausa | Aviso de compra pausada |
| `gracias` | Venta confirmada | Total, medios de pago y vuelto durante 8 segundos; luego vuelve a `reposo` |

**Garantías implementadas (con pruebas locales):**
- El estado se valida en el Worker y otra vez dentro del Durable Object: máximo 100 productos, precios y cantidades enteras no negativas, hasta 5 pagos, texto acotado y solo cuatro tipos permitidos.
- El estado se guarda en el almacenamiento del Durable Object; una pantalla que se conecta tarde recibe el estado actual. La alarma devuelve la pantalla a reposo tras el agradecimiento.
- Mientras se muestra el agradecimiento se ignoran los avisos tardíos de `reposo` o de carrito vacío (los que genera limpiar el carrito después de la venta). Un carrito con productos o una pausa sí lo reemplazan.
- Un fallo, un tiempo de espera (4 s) o la caída del Durable Object **no impide cobrar ni confirmar una venta**: el cobro no espera a la pantalla y el error solo se informa en la caja.
- Los cambios de carrito no se auditan (serían miles de escrituras en D1); los demás estados sí.

**Promociones desactivadas en el modo gratuito.** No se configura R2 ni se suben imágenes o videos. La pantalla en vivo mantiene el mensaje fijo de bienvenida cuando no hay venta.

**Accesibilidad:** la pantalla declara `lang="es"`, tiene una región `aria-live` que anuncia el total, la pausa y el agradecimiento sin repetir mensajes, y avisa cuando se pierde la conexión. No se probó con un lector de pantalla real.

**Límites conocidos:**
- La pantalla del cliente exige una sesión iniciada: se abre desde el botón «Abrir pantalla cliente» de la caja (sin `noopener`, para que herede la sesión; si ya estaba abierta se le envía el token vigente por `postMessage`). Si la sesión (8 h) termina, la pantalla se detiene y pide abrirla de nuevo desde la caja. Una conexión WebSocket ya abierta no se corta al cerrar sesión en la caja hasta que se desconecta.
- Hay una sola sala de pantalla para todo el Worker (`customer-screen`): es una sola caja, como se decidió.
- Si dos cajas publican a la vez, gana el último mensaje recibido.
- Se despliega en Workers Free, con límites diarios de CPU, invocaciones, D1 y Durable Objects. Al alcanzar un límite gratuito, las operaciones pueden fallar temporalmente; no se habilitará un plan pagado.

## Imprimir la boleta en una impresora térmica
El botón **«Imprimir boleta»** del comprobante (`public/index.html`, `#print-receipt`) usa el diálogo de impresión
del propio navegador (`window.print()`), igual que los botones de imprimir los reportes. Mientras se imprime, una
regla CSS (`styles.css`, `body[data-print-receipt]`) oculta todo lo demás y deja solo el contenido de la boleta,
con fuente monoespaciada y un ancho de página de 80 mm (`@page { size: 80mm auto }`, variable `--receipt-width: 72mm`
para el área imprimible). Esto funciona **sin código adicional** con cualquier impresora térmica de boletas que
esté instalada en el computador como una impresora normal del sistema operativo (la mayoría de las impresoras
térmicas USB de 80 mm que se venden en Chile — Epson TM-T20, Xprinter, Bixolon, Elgin, etc. — traen un controlador
de Windows para esto): el navegador abre el diálogo de impresión, se elige esa impresora como destino y el propio
controlador traduce la página a los comandos que entiende el hardware.

**Qué hay que hacer para que funcione en una caja real:**
1. Instalar el controlador de la impresora térmica en el computador de la caja (lo entrega el fabricante).
2. Confirmar en las propiedades de esa impresora que el tamaño de papel sea 80&nbsp;mm (o 58&nbsp;mm; en ese caso
   cambiar `--receipt-width` a `48mm` y `@page` a `58mm auto` en `styles.css`).
3. Presionar «Imprimir boleta» y elegir esa impresora en el diálogo; para que no pregunte cada vez, marcarla como
   impresora predeterminada del navegador para este sitio (en Chrome: ajustes de impresión → Destino, o políticas
   de kiosco para evitar el diálogo por completo).

**Esto no se probó contra una impresora física** (aquí no hay hardware ni navegador): revisado solo el HTML, el
CSS y el cableado del botón. Antes de confiar en él para la demostración, probarlo con la impresora real.

**Alternativas si esto no basta** (no implementadas; serían el siguiente paso si se necesitan):
- **WebUSB / Web Serial** (Chrome/Edge, no Safari): el navegador habla directo con la impresora en comandos
  ESC/POS (corte automático, sin diálogo de impresión), pero exige programar esos comandos para el modelo exacto
  y pedir permiso del dispositivo la primera vez.
- **Un agente de impresión local**: un programa pequeño en el computador de la caja que recibe la boleta desde el
  navegador (por ejemplo por HTTP local) y la manda a la impresora. Es lo que usan sistemas como Square o Loyverse;
  más flexible (sirve con impresoras de red) pero es software adicional que instalar y mantener, fuera de
  Cloudflare.

## Funciones POS aún pendientes

Este corte no implementa recepción/órdenes de compra, conteos cíclicos, reservas, movimientos entre sucursales, devoluciones parciales ni reembolsos, ni generación de archivos XLSX/PDF desde el servidor. La interfaz de auditoría muestra los eventos escritos desde esta migración; no incluye los documentos históricos previos de MongoDB. La gestión de usuarios se limita a los endpoints enumerados; faltan filtros/paginación de interfaz en la administración de personal y permisos configurables por acción. No ofrece imágenes de producto ni promociones con archivos en el despliegue gratuito sin R2. No se migran promociones, archivos ni históricos previos de Django (hay que volver a cargarlos). Los descuentos son reglas POS locales, no promociones sincronizadas.

## Preparar despliegue (sin importar datos)

Requiere Node.js y acceso a una cuenta Cloudflare con Wrangler. Inicia sesión con `npx wrangler login`. El identificador de base incluido en `wrangler.toml` es un marcador; reemplázalo por el ID que entrega el primer comando antes de aplicar migraciones o desplegar.

```sh
cd cloudflare
npx wrangler login
# Aplica migraciones pendientes antes de publicar cambios que las usan.
npx wrangler d1 migrations apply punto-aparte-pos --remote
npx wrangler secret put ANALYZER_API_URL
npx wrangler secret put ANALYZER_API_TOKEN
npx wrangler deploy
# El Durable Object DisplayRoom usa SQLite, disponible en Workers Free.
```

Configura `ANALYZER_API_URL` como la URL HTTPS base del analizador y `ANALYZER_API_TOKEN` con el secreto servidor-a-servidor que ese analizador espera. El Worker usa el service binding privado del analizador; el mismo valor se configura como `POS_INTEGRATION_TOKEN` en el analizador para autorizar consultas de stock. Sin esas variables, importar/notificar tickets y consultar stock no funcionarán. No guardes el token en el código ni en `wrangler.toml`.

### Comprobación posterior al despliegue

```sh
node scripts/smoke-remote.mjs https://TU-WORKER.workers.dev
```

Verifica sin contraseñas que el Worker responde y que la pantalla (WebSocket), las rutas protegidas y la actualización de la pantalla exigen sesión (usa `--skip-ws` si tu Node no tiene `WebSocket` global). No prueba flujos con sesión ni la creación de ventas.

### Provisionamiento explícito

Las migraciones crean tablas y triggers, pero **no insertan usuarios, productos, categorías, marcas, proveedores ni stock**. Primero crea el administrador desde una terminal interactiva; el script oculta la contraseña y solo pasa su hash a Wrangler:

```sh
node scripts/provision-user.mjs admin "Administración" admin --remote
node scripts/provision-user.mjs caja1 "Nombre cajero" cashier --remote
```

Luego inicia sesión como administrador en la interfaz. Crea las categorías, marcas y proveedores que correspondan y elige una de estas opciones para los productos:

- Alta/edición manual con `stock_reason` o `reason` descriptivo; no se permite omitir el stock inicial.
- Importación CSV manual en dos pasos, desde una fuente separada de conteo verificado y con cada `current_stock` presente. El administrador debe revisar la vista previa y confirmar.

Los valores de precios se expresan como pesos chilenos enteros. La migración no modifica `products.stock`. El costo de productos preexistentes al migrar desde el primer esquema queda **desconocido (`NULL`)**, no se inventa; actualízalo desde una fuente verificada. En ningún caso se debe importar la base Django, el Excel del repositorio o stock de demostración automáticamente. Confirma los conteos en D1 y realiza una venta de prueba controlada antes de habilitar caja.

`--local` está disponible para provisionar usuarios en la base local después de aplicar allí las migraciones. Wrangler puede requerir instalación/acceso de red en el entorno de despliegue.

## Desarrollo y pruebas

Desde este directorio:

```sh
npm test
python3 -m unittest discover -s tests -p '*_test.py'   # 17 pruebas de esquema con las 7 migraciones
```

Las pruebas Node cubren validación de tickets/carrito, login, permisos de caja/admin, anulaciones, límites DST de Santiago, informes, anulaciones separadas, cierre auditado, CSV de inventario/costos desconocidos, catálogo, descuentos y pagos. Las pruebas SQLite aplican las siete migraciones y comprueban reportes diarios que excluyen anulaciones de totales pero las mantienen en listas, junto con restricciones previas de ventas, pagos, stock y personal. No sustituyen una prueba de integración en una cuenta D1 real.

## Bloqueadores y límites conocidos

- Para el despliegue gratuito no se crea ni se configura un bucket R2. La carga de promociones con archivos queda desactivada.
- Workers Free, D1 Free y Durable Objects SQLite tienen cuotas incluidas; al excederlas, algunas operaciones fallan hasta reiniciarse la cuota. No cambiar al plan Workers Paid.
- Si no se configura `GEMINI_API_KEY`, el analizador conserva el ingreso manual; no se dependerá de un servicio de IA que pueda generar cargos.
- Las apps están desplegadas en `https://punto-aparte-pos.yoposisi277.workers.dev` y `https://libreria-analizador-api.yoposisi277.workers.dev`; los smoke tests remotos pasaron. El secreto servidor-a-servidor está configurado en ambos Workers.
- Las D1 remotas tienen 948 productos de prueba con stock simulado, no inventario real. El POS puede cobrar esos productos tras crear usuarios; el banner advierte que no deben usarse para ventas reales.
- No se ha probado el ciclo de ticket/venta con usuarios reales en los Workers; los smoke tests no sustituyen esa prueba autenticada.
- La vista previa de importación caduca a los 15 minutos; todavía no hay limpieza periódica de vistas vencidas ni carga de más de 100 productos por lote.
- Costos, nombres de categorías/marcas/proveedores o historiales previos que no existían no se reconstruyen automáticamente.
- Los avisos que fallen requieren reintento; no hay cola automática programada.
- La interfaz y el modelo son deliberadamente acotados: no incluyen los flujos y módulos enumerados como pendientes. Mantén Django en operación hasta implementar, validar y migrar cada área restante por separado.
