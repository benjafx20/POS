# Backend Cloudflare del analizador

Implementación independiente para Cloudflare Workers + D1. No modifica ni migra automáticamente Django ni contiene copias de su base local. Para pruebas autorizadas, la D1 remota contiene 948 productos de demostración con stock simulado, no inventario real. No debe usarse para ventas reales.

## Endpoints implementados

Se conservan los paths y las formas de respuesta del cliente Django:

- `GET /health/`
- Auth: `GET /api/auth/csrf/`, `POST /api/auth/entrar/`, `POST /api/auth/salir/`, `GET /api/auth/yo/`
- Listas (rol Vendedor): `POST /api/listas/escanear/` (hasta 5 archivos combinados: fotos JPEG/PNG/WebP y/o varios PDF; todos forman una lista y cotización), `POST /api/listas/manual/`, `POST /api/listas/:id/guardar/` (opcional, después del análisis; guarda nombre y datos para reutilizar), `GET /api/listas/buscar/?q=` (artículos), `GET /api/listas/productos/?q=` (productos por texto o código de barras), `POST /api/listas/productos/:id/codigo/` (asociar un código de barras), `GET /api/listas/guardadas/?q=` y `POST /api/listas/guardadas/:id/usar/` (listas guardadas y reutilización), `GET /api/listas/:id/`, `POST /api/listas/:id/editar/`, `POST /api/listas/:id/boleta/` (genera o actualiza el ticket y devuelve la boleta), `POST /api/listas/:id/confirmar/` (ruta heredada por artículo) y `GET /api/listas/:id/cotizacion/?gama=...`
- Órdenes (rol Vendedor, solo las propias): `POST /api/ordenes/`, `GET /api/ordenes/:numero/`, `GET /api/ordenes/:numero/boleta/`. **El cobro ya no existe en esta app**: lo hace el POS por la API de integración.
- Puente POS con `Authorization: Bearer ...`: `GET /api/integracion/stock` consulta el inventario oficial; `GET /api/integracion/ordenes/:numero/` y `POST /api/integracion/ordenes/:numero/vendida/` intercambian tickets.
- Administración con sesión de administrador: `GET/POST /api/admin/users`, `PATCH /api/admin/users/:id`, `GET/POST/PATCH /api/admin/catalog/articles`, `GET/POST/PATCH /api/admin/products`, `GET /api/admin/synonyms`, `PATCH /api/admin/synonyms/:id` y `GET /api/admin/audit`

El POS es la fuente oficial del stock: búsqueda, revisión de listas y cotizaciones consultan su API mediante un service binding privado y token autenticado. Si el POS no responde, la solicitud muestra un error en vez de presentar el stock local como vigente. La creación de ticket **no reserva ni descuenta stock**; el POS valida existencias al cobrar. El marcado POS (`vendida`) es idempotente para el mismo `venta_id`.

El escaneo verifica la firma de fotos JPEG/PNG/WebP y PDF, con máximo 5 MiB por archivo y 12 MiB total. Gemini usa `GEMINI_API_KEY` como secret de Worker. Si la clave falta o la lectura falla, la respuesta incluye `alternativa: "manual"`; la entrada manual sigue disponible.

El cliente web (vendedor y panel de administración) se publica desde `public/` junto al Worker y conserva los paths de API descritos arriba. React/ReactDOM/htm se cargan desde versiones fijas de CDN con SRI (`integrity`); el HTML de inicio incluye CSP y pasa por el Worker, que añade cabeceras anti-iframe y `nosniff`. La administración web básica permite administrar usuarios, artículos, gamas, productos y aprobar sinónimos; no uses Django Admin contra D1.

## Configuración

Secretos y variables: `GEMINI_API_KEY` y `POS_INTEGRATION_TOKEN` (secrets); `GEMINI_MODEL` (opcional, por defecto `gemini-2.5-flash`) y `POS_API_URL` (URL HTTPS base del POS).

1. Instalar Node.js y ejecutar `npm install` dentro de `cloudflare/`.
2. Crear una base vacía: `npx wrangler d1 create libreria-analizador`.
3. Copiar el `database_id` mostrado a `wrangler.toml`.
4. Crear tablas: `npx wrangler d1 migrations apply libreria-analizador --remote` (aplica las migraciones 0001 a 0004; la 0004 permite marcar explícitamente las listas que se desean reutilizar).
5. Configurar `POS_API_URL` en `wrangler.toml` y usar el mismo token compartido como `POS_INTEGRATION_TOKEN` en este Worker y `ANALYZER_API_TOKEN` en el POS.
6. Configurar `GEMINI_API_KEY` y `POS_INTEGRATION_TOKEN` como secrets con Wrangler.
7. Desplegar: `npx wrangler deploy`.

Para probar localmente: `npx wrangler d1 migrations apply libreria-analizador --local`, `npx wrangler dev`. Tests: `npm test` (54 pruebas Node; requieren Node 22.5 o superior por `node:sqlite`, que imprime un aviso de módulo experimental) y `python3 test/schema_test.py` (5 pruebas de esquema SQLite). No uses `python -m unittest test.schema_test`: el nombre `test` choca con el paquete `test` de la biblioteca estándar de Python.

### Provisionar usuarios

Instala dependencias del Worker (`npm install`) y crea cada usuario explícitamente con Wrangler configurado. El comando requiere escoger `--remote` o `--local`, pide la contraseña dos veces sin mostrarla y no permite reutilizar un username existente:

```sh
node scripts/provision-user.mjs \
  --database libreria-analizador --remote \
  --username vendedor1 --role Vendedor
```

Roles válidos: `Administrador` y `Vendedor`; el cobro y el rol Cajero pertenecen al POS. Las contraseñas requieren al menos 8 caracteres, mayúscula, minúscula, número y símbolo. El script almacena PBKDF2-SHA256 en cuatro etapas de 100.000 iteraciones (límite de Workers) y no acepta la contraseña como argumento ni la imprime. Para pruebas locales cambia `--remote` por `--local`.

### Importar catálogo CSV

El importador acepta CSV UTF-8 separado por coma o punto y coma, con encabezados normalizados (acepta acentos y mayúsculas). El formato canónico del catálogo del analizador es:

```csv
sku,nombre,articulo,precio,stock,marca,codigo_barras,categoria
```

Obligatorios en cada fila: `sku`, `nombre`, `articulo`, `precio` y `stock`. `marca`, `codigo_barras`, `categoria` y `gama` son opcionales (la gama ya no se clasifica: si la columna falta o viene vacía, se usa un valor interno fijo, invisible para quien use el sistema). Alias de columnas aceptados: `codigo_sku`/`codigo`, `nombre_producto`/`producto`, `nombre_articulo`, `linea`, `precio_unitario`, `stock_actual`/`existencias`/`cantidad_stock`, y `barcode`/`ean`. Precio y stock deben ser enteros no negativos; stock vacío, ausente, fraccionario o duplicados de SKU se rechazan.

Primero genera un archivo SQL dentro de `cloudflare/`, declara el origen del conteo y confirma expresamente que revisaste los valores:

```sh
node scripts/import-catalog.mjs /ruta/al/catalogo.csv \
  --output generated/catalogo-import.sql \
  --stock-source "conteo físico verificado AAAA-MM-DD" \
  --confirm-stock --remote
```

Revisa el CSV y SQL generados; luego aplícalos al D1 remoto:

```sh
npx wrangler d1 execute libreria-analizador --remote \
  --file generated/catalogo-import.sql
```

`--remote` puede sustituirse por `--local` para generar un script destinado al D1 local. También se puede pedir al importador que ejecute Wrangler después de generar el archivo, agregando `--apply --database libreria-analizador`; la opción requiere elegir `--remote` o `--local`. El SQL no actualiza SKU existentes: el insert de productos falla por conflicto en vez de sobrescribir stock. Puede crear primero filas de gama/artículo que ya existían o quedaron sin producto si la aplicación falla; los productos se insertan en una única sentencia. Archivos generados bajo `generated/*.sql` están ignorados por Git.

El importador solo usa el CSV que indiques; no consulta `db.sqlite3`, no extrae datos de Django y no migra nada automáticamente. El valor de `--stock-source` y `--confirm-stock` son declaraciones del operador, no verificación automatizada: no importes CSV con stock de simulación ni conviertas valores ausentes en cero. Comprueba procedencia y cantidades antes de aplicar.

No se importan usuarios ni datos de Django/Mongo automáticamente. El panel web implementa las tareas administrativas operativas del analizador, pero no todas las acciones de Django Admin (por ejemplo, administración de colegios/cursos ni eliminación de registros referenciados). La auditoría D1 comienza al aplicar las migraciones; no incluye eventos históricos de MongoDB. La columna `stock` tampoco tiene valor por defecto en el esquema.

Para una UI alojada en otro origen, configura `ALLOWED_ORIGINS` con orígenes exactos separados por coma. La UI debe usar `credentials: "include"` y conservar `X-CSRFToken`.

## Diferencias y límites conocidos

- D1 reemplaza el almacenamiento relacional del analizador; los datos existentes y usuarios Django no se importan.
- Los hash Django no se verifican; las cuentas se deben provisionar en D1 con el formato PBKDF2 de este backend.
- El emparejamiento de texto (`src/texto.js`) es un port del `texto.py` del Django vigente, incluido el cálculo de `difflib.SequenceMatcher`. Se valida con valores generados por el propio Python (`test/fixtures/texto_golden.json`: 150 pares de similitud, 30 emparejamientos con el catálogo real, normalización, abreviaturas y reparación de caracteres). No se porta la heurística «autojunk» de difflib, que solo actúa con textos de 200 caracteres o más.
- Los tickets se numeran `T-0001`, `T-0002`… como el Django vigente (los tickets creados antes con `POST /api/ordenes/` conservan su forma anterior).
- Roles: la aplicación tiene solo el rol Vendedor, más la cuenta `Administrador` (equivale al sitio de administración de Django: catálogo, sinónimos, usuarios y auditoría). El rol «Cajero» ya no se usa ni se puede asignar; la restricción de la tabla `users` aún lo admite porque SQLite no permite cambiarla sin reconstruir la tabla.
- Las listas guardadas son compartidas entre vendedores (como en el Django vigente): cualquiera puede buscarlas y copiarlas; abrir la lista ajena directamente sigue prohibido. No se guardan fotos ni PDF, solo el texto y las líneas.
- La ruta heredada `/confirmar/` corrige el artículo pero no cambia el producto elegido de la línea (igual que en Django); la interfaz usa `/editar/`.
- Se auditan en D1 el escaneo, el ingreso manual, la confirmación, la reutilización, el ticket generado y la asociación de códigos. Las ediciones de líneas no se auditan (serían una escritura por cada clic en + o −).
- La búsqueda de productos lee el catálogo completo en cada consulta (cientos de filas por búsqueda): con catálogos grandes conviene añadir un prefiltro SQL antes de acercarse a la cuota de lecturas de D1.
- **No existe la clasificación Económica/Premium.** Se quitó de la administración del catálogo, de la interfaz del vendedor y de la API: ya no hay forma de elegir, crear ni ver una «gama» en ningún lugar del sistema; internamente queda un único valor fijo (migración `0004_gama_unica.sql`), solo para cumplir una restricción de la base de datos heredada del diseño original. Se sugiere siempre el producto más barato del artículo y el vendedor puede cambiarlo por cualquier otro.
- Las rutas heredadas `GET /api/listas/:id/cotizacion/?gama=` y `POST /api/ordenes/` (que exigían elegir una gama) se eliminaron: estaban sin usar por la interfaz desde el port del Django vigente y duplicaban lo que ya hacen `POST /api/listas/:id/boleta/` (cotiza y genera el ticket) y `GET /api/ordenes/:numero/` (consulta de solo lectura).
- La UI desplegada es estática y conserva los paths de API. No se sirve Django ni su Admin.
- No se importan eventos históricos de MongoDB ni se reconstruye el estado histórico de datos. Otras rutas de Django no listadas no están implementadas.


## Comprobación posterior al despliegue
`node scripts/smoke-remote.mjs https://TU-WORKER.workers.dev` verifica sin contraseñas que el Worker responde, que la interfaz se sirve, que todo lo protegido exige sesión y que la API de integración exige el token (y avisa si falta el secreto `POS_INTEGRATION_TOKEN`). No prueba flujos con sesión.

### Listas escolares guardadas

El analizador trae 28 listas 2026 (Colegio Las Rastras y Colegio Inglés de Talca, de Pre Kínder a IV Medio) en `src/listas_semilla.js`; la versión legible está en `seed/listas/listas_2026.json`. **Se cargan solas**: la primera vez que un vendedor abre «Listas guardadas» después de desplegar, el Worker agrega las que falten (si el catálogo ya tiene productos). No hace falta correr comandos ni migraciones.

Para cargar otras listas a mano también está `node scripts/import-listas.mjs https://TU-ANALIZADOR.workers.dev <usuario_vendedor> [archivo.json]`, que usa la API normal (ingreso manual + guardar) y salta las ya guardadas.

## Port del analizador Django vigente
Se portó a Worker + D1 lo que el Django vigente tiene y el Worker no tenía: listas con nombre, colegio, curso, año y categoría; varias fotos o PDF por lista; producto concreto por línea con precio unitario y total; búsqueda de productos por texto o código de barras; asociación de códigos desconocidos; edición después del análisis; listas guardadas y reutilizables; ticket y boleta de cotización con nombre; roles reducidos a Vendedor. Las pruebas usan SQLite real (`node:sqlite`, `test/helpers/d1.js`) con las tres migraciones; no se probó contra D1 remoto ni con Gemini real.

## Correcciones de la última revisión
- Las rutas `/api/admin/*` estaban dentro del bloque de órdenes del enrutador y nunca se alcanzaban (respondían 404). Ahora se despachan con control del rol `Administrador`.
- `parseCookies` fallaba con `TypeError` cuando la solicitud no traía cookies (`headers.get('cookie')` devuelve `null`): las rutas protegidas respondían 500 en vez de 401/403. También tolera cookies mal codificadas.
- Se añadieron pruebas que pasan por `worker.fetch` (`test/dispatch.test.js`); las pruebas de administración anteriores llamaban directamente a `handleAdminRoute` y no cubrían el enrutamiento.
