# Revisión del trabajo Cloudflare (POS y analizador)

Todo lo de este documento sale de inspeccionar y ejecutar el contenido del ZIP `integrados.zip`. No se desplegó nada, no se creó ningún recurso remoto, no se leyó ni se tocó ningún secreto y no se modificó ninguna aplicación ni base Django.

## 1. Qué contiene el ZIP
- `pos/`: proyecto Django del POS (apps `auditoria`, `clientes`, `inventario`, `listas`, `pantalla`, `reportes`, `usuarios`, `ventas`), su carpeta `cloudflare/` (Worker, 7 migraciones D1, `public/`, `tests/`, `wrangler.toml`, `package.json`, README), `media/` y `Lista de productos.xlsx`.
- `analizador/`: proyecto Django del analizador (`listas`, `ordenes`, `catalogo`, `usuarios`, `auditoria`, `config`, `pruebas`, `herramientas`, `data`, `docs`) y su `cloudflare/` (Worker, migraciones D1, `test/`, `wrangler.toml`, README).
- Archivos que **no conviene enviar** en un ZIP: `pos/.env` (archivo de secretos; no lo abrí), `pos/.venv` y `pos/venv` (≈230 MB cada uno, binarios de macOS), `pos/.git` y `.DS_Store`. Excluidos de lo que te devuelvo.
- Faltan, y por eso no pude verificar: `node_modules`/Wrangler (no hay red aquí; las pruebas Node usan solo `node:test`, así que no hacen falta), un entorno Django ejecutable (el `.venv` es de macOS) y cuenta Cloudflare. **No ejecuté las suites Django de ninguno de los dos proyectos.**

## 2. Errores encontrados y corregidos

### POS Cloudflare
1. **Bucle infinito de cotizaciones (grave, reproducido).** `renderCart()` llamaba siempre a `refreshQuote()` y este llamaba a `renderCart(false)`, que volvía a cotizar. Con un DOM simulado, un solo `renderCart()` generó 61 llamadas a `/api/sales/quote` y 60 a `/api/display/state` antes de que yo cortara la simulación. Cada vuelta además escribía en D1. Corregido: `renderCart(false, false)` solo repinta. Ahora un `renderCart()` produce 1 cotización y 1 aviso a la pantalla.
2. **La casilla «Sin descuento» dejaba de funcionar** tras el primer repintado (su escuchador quedaba con `refresh=false`). Ahora siempre recotiza.
3. **El cobro esperaba a la pantalla del cliente.** `checkout` hacía `await` del aviso «gracias»; una pantalla colgada retrasaba el comprobante y el historial, y la petición no tenía tiempo máximo. Ahora no se espera, y cada aviso tiene tiempo máximo de 4 s. En la simulación el cobro termina en ~11 ms con la pantalla colgada y el «gracias» se envía en orden cuando se libera la cola.
4. **Un aviso tardío de «reposo» pisaba el agradecimiento.** Limpiar el carrito después de la venta puede enviar `reposo` o carrito vacío. Ahora el Durable Object los ignora durante los 8 s del agradecimiento (un carrito con productos o una pausa sí lo reemplazan).
5. **Cada cambio de carrito escribía una fila de auditoría en D1** (volumen peligroso en el plan gratuito). Ahora solo se auditan los estados que no son `carrito`.
6. **Subida de videos: copia completa en memoria.** Se leía todo el archivo con `arrayBuffer()` además del `formData()`. Ahora solo se leen los primeros 16 bytes para validar la firma y R2 recibe el `Blob`.
7. **Entrega de media:** se añadieron `Content-Length`, `ETag` y soporte de `HEAD`.
8. **Archivos huérfanos en R2:** nuevo `POST /api/promotions/admin/cleanup` (solo admin; por defecto solo informa, no toca archivos de menos de 10 minutos).
9. **Accesibilidad de la pantalla del cliente:** región `aria-live` que anuncia total, pausa y agradecimiento (verificado solo con pruebas estáticas, no con un lector de pantalla).

### Analizador Cloudflare
10. **Las rutas `/api/admin/*` eran inalcanzables** (estaban dentro del bloque de órdenes del enrutador; respondían 404). Las pruebas existentes llamaban directamente a `handleAdminRoute`, por eso no lo detectaban. Corregido y cubierto con pruebas que pasan por `worker.fetch`.
11. **`parseCookies` fallaba con `TypeError` si no había cookies** (`headers.get('cookie')` devuelve `null`): toda ruta protegida respondía 500 en vez de 401/403. También tolera cookies mal codificadas.

### Revisado sin encontrar errores
- Roles: `/api/promotions/admin*` exige `admin`; `/api/display/state` exige `admin` o `cashier`; sin sesión responde 401.
- Validación y limpieza de archivos: firma real, extensión, tipo y tamaño (incluido `Content-Length` previo); limpieza del objeto si D1 falla; borrado del anterior al reemplazar o eliminar.
- Rangos de bytes (`a-b`, `a-`, `-n`, fuera de rango → 416 con `Content-Range: bytes */N`) y rutas con `..` o claves inválidas.
- Estado en tiempo real: validado en el Worker y de nuevo en el Durable Object; persistido; alarma de retorno a reposo.
- Acceso: `/customer-screen.html` se sirve como archivo estático público y hay un enlace desde la aplicación de caja.

## 3. Verificación realizada (resultados reales)
| Comando | Antes | Después |
|---|---|---|
| `cd pos/cloudflare && node --test` | 27 pruebas, 27 OK | **56 pruebas, 56 OK** |
| `cd pos/cloudflare && python3 -m unittest discover -s tests -p '*_test.py'` | 17 OK | 17 OK |
| `cd analizador/cloudflare && node --test` | 11 OK | **49 pruebas, 49 OK** |
| `cd analizador/cloudflare && python3 test/schema_test.py` | 5 OK | 5 OK |
| `node --check` sobre todos los `.js` de `src`, `public` y pruebas (ambos) | — | sin errores |
| Parseo de ambos `wrangler.toml` (`tomllib`) | — | OK |

Además comprobé que el parche, aplicado sobre una copia del original, reproduce exactamente los archivos modificados, y que no cambió ningún archivo fuera de las dos carpetas `cloudflare/`.
(Nota: `python -m unittest test.schema_test` del analizador falla por un choque de nombres con el paquete `test` de Python; el comando correcto es `python3 test/schema_test.py`.)

**Lo que estas pruebas no validan:** usan D1, R2, Durable Objects, WebSockets y DOM **simulados** en Node. No se ejecutó `wrangler dev` ni un despliegue. El comportamiento real de WebSocket, hibernación del Durable Object, R2 y las cuotas del plan gratuito está sin verificar.

## 4. Paridad con Django (por lectura del código; no es una prueba de comportamiento)

### POS
| Función Django | En Cloudflare |
|---|---|
| Login, sesión, cambio de contraseña, gestión de personal | Presente (`/api/auth/*`, `staff.js`) |
| Productos, importación de catálogo con vista previa, marcas y proveedores | Presente (`catalog.js`) |
| Mermas | Presente (`/api/inventory/write-offs`) |
| Descuentos | Presente (`discounts.js`) |
| Cotizar, vender, anular, historial, comprobante | Presente (`worker.js`, `app.js`) |
| Reportes, exportación CSV, cierre de caja | Presente (`reports.js`) |
| Auditoría | Presente (`audit.js`) |
| Pantalla del cliente y promociones | Presente (este bloque) |
| Integración con el analizador (ticket y aviso de venta) | Presente, diseño distinto (`/api/tickets/{código}` + aviso con reintento) |
| Fijar precios por producto o por margen en bloque | **No se encontró equivalente** |
| Exportar a Excel y PDF | **No se encontró** (solo CSV e impresión) |
| App `clientes` | **No se encontró** (en Django sus rutas están vacías) |
| Módulo `listas` embebido en el POS Django (cargar, importar, tickets) | **No replicado**: se reemplazó por la integración con el analizador |

### Analizador
Las 10 rutas del analizador Django que hay en el ZIP (escanear, manual, buscar, confirmar, cotización, crear orden, consulta y pago de orden, ticket de integración y marcar vendida) tienen su equivalente en el Worker, con Gemini (1 llamada a `generativelanguage` en `index.js`), normalización, similitud y sinónimos portados.
**Ojo:** el Django del analizador que viene en el ZIP es una versión anterior. Si el analizador vigente es el que tiene boleta, listas guardadas, PDF/varias fotos, búsqueda de productos y códigos de barras asociados, **nada de eso existe en Cloudflare** y la paridad hay que rehacerla con ese código.

## 4 bis. Port del analizador vigente a Cloudflare (nuevo)
Decisiones confirmadas: el Django vigente es el más nuevo, solo existe el rol Vendedor y **POS y analizador son dos aplicaciones independientes que se comunican solo por API** (el POS lee el ticket con `/api/integracion/ordenes/…`; no comparten base de datos). El contrato de esa API no cambió y se probó de punta a punta.

Qué se portó (`analizador/cloudflare/`): migración `0003`; `src/texto.js` (port fiel de `texto.py`, validado contra valores que genera el propio Python: 150 pares, 30 emparejamientos con el catálogo real, normalización y reparación de caracteres rotos); `src/lector.js` (varias fotos o PDF, reintentos 429/503); `src/listas.js` (listas con metadatos, producto elegido por línea, búsqueda de productos por texto o código, códigos asociados, edición, listas guardadas y reutilización, ticket `T-0001` y boleta con IVA); rutas nuevas y retiro del cobro y del rol Cajero; interfaz vigente del vendedor + el panel de administración existente.
Verificación: 49 pruebas Node (antes 11) sobre **SQLite real** (`node:sqlite`) con las tres migraciones, Gemini simulado, rutas por `worker.fetch` y una prueba que cruza todas las rutas `/api/` de la interfaz con las del Worker. 5 pruebas de esquema SQLite.
No verificado: D1 remoto, Gemini real, la interfaz en un navegador (carga sin errores con un DOM simulado, pero no se vio renderizada) y el aspecto visual al combinar los estilos del vendedor y de administración.
Diferencias respecto del Django (documentadas en el README del analizador): auditoría en D1 en lugar de MongoDB (sin auditar cada edición), `/confirmar/` heredado sin cambio de producto, sin gama Premium en la interfaz, la búsqueda de productos lee todo el catálogo por consulta, y no se portó `autojunk` de difflib.

## 4 ter. Cierre: despliegue y comprobación
- `DESPLIEGUE_CLOUDFLARE.md`: cómo se conectan los dos Workers (secreto compartido `POS_INTEGRATION_TOKEN` = `ANALYZER_API_TOKEN`, sin base compartida), comandos en orden para cada uno, verificación manual posterior y tabla de fallos probables. **Es una guía: no se ejecutó nada.**
- `scripts/smoke-remote.mjs` en ambos proyectos: comprobación rápida sin contraseñas de un Worker desplegado. Se probó contra los Workers servidos por HTTP local (no contra Cloudflare); el chequeo del WebSocket solo se ejecuta contra un despliegue real.

## 5. Pendientes actuales
1. Registrar el subdominio gratuito `workers.dev`, desplegar ambos Workers y configurar el secreto compartido; D1 está creado/migrado.
2. Completar en navegador los flujos autenticados de la pantalla cliente y WebSocket/Durable Object.
3. Cargar catálogos con datos verificados; el stock real se mantiene en el POS. Gemini queda desactivado y se puede ingresar la lista manualmente para evitar costes.
4. Si se necesitan, decidir paridad adicional con Django: precios por margen en bloque, exportación XLSX/PDF y módulo de clientes.
5. Pendientes menores: prefiltro en la búsqueda de catálogo, cierre de WebSocket al cerrar sesión y prueba de accesibilidad con lector real.


> **Actualización posterior:** esta revisión describe el estado al momento de escribirla. Después se implementó la pantalla con sesión y los datos de prueba con stock simulado. El preflight más reciente se resume a continuación; el estado detallado está en `LEEME_TRASPASO.md`.

## 6. Preflight posterior (2026-12-01)
- Pruebas actuales: POS 68 Node + 17 esquema; analizador 54 Node + 5 esquema.
- Se separaron utilidades del entrypoint del analizador para que Wrangler no trate exports de constantes como handlers del Worker.
- Se añadió ReactDOM a la página del analizador, que no montaba en navegador sin esa dependencia; ahora muestra el inicio de sesión.
- El aprovisionador del analizador acepta `--remote`/`--local` y solo admite `Administrador` y `Vendedor`.
- Las pruebas DOM de la pantalla cliente cubren token ausente/expirado, cabeceras de promociones, token renovado y reconexión. En navegador local, la pantalla muestra el requisito de sesión.
- Las migraciones locales, `wrangler dev --local`, los dos smoke tests y `wrangler deploy --dry-run` pasaron con Workers/D1 locales e integración simulada.
- Después de este preflight se autenticó Wrangler en la cuenta autorizada; ya se crearon ambos D1 remotos y se aplicaron sus migraciones. A petición del usuario, se excluyó R2 y la carga de imágenes/videos para evitar suscripción/cargos. Posteriormente se desplegaron ambos Workers en `yoposisi277.workers.dev`, se configuraron los secretos de integración y pasaron los smoke tests remotos. Siguen pendientes los flujos autenticados; Gemini se deja desactivado para evitar posibles cargos.
