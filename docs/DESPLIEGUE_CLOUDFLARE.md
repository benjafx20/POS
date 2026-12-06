# Despliegue en Cloudflare: POS y analizador

**Estado al 2026-12-01:** ya se desplegaron los dos Workers y sus D1 remotas están creadas/migradas. El subdominio gratuito asignado por Cloudflare es `yoposisi277.workers.dev`. Los secretos de integración ya están configurados y los smoke tests remotos pasaron. Para probar se cargaron 948 productos en ambas D1 con stock simulado (inventario ficticio). No se usa R2 ni se configuró Gemini. Faltan usuarios remotos y pruebas manuales autenticadas.

## 0. Cómo se conectan las dos aplicaciones
Son dos Workers independientes, cada uno con su propia base D1. **No comparten base de datos.** Se comunican solo por HTTP:

```
Vendedor ──► ANALIZADOR (listas, productos, boleta, ticket T-0001, estado PENDIENTE)
                 ▲
                 │  GET  /api/integracion/ordenes/{ticket}/            (el POS lee el ticket)
                 │  POST /api/integracion/ordenes/{ticket}/vendida/    (el POS informa la venta)
                 │  Authorization: Bearer <secreto compartido>
Cajero  ──► POS ─┘
```
El secreto es **el mismo valor** en los dos lados: en el analizador se llama `POS_INTEGRATION_TOKEN` y en el POS `ANALYZER_API_TOKEN`. El POS además necesita `ANALYZER_API_URL` (la URL del Worker del analizador). Genera el secreto con una herramienta local (por ejemplo `openssl rand -base64 32`) y no lo pegues en chats ni en archivos del repositorio.

## 1. Requisitos
La cuenta ya tiene asignado el subdominio gratuito `yoposisi277.workers.dev`; las URLs reales son `https://libreria-analizador-api.yoposisi277.workers.dev` y `https://punto-aparte-pos.yoposisi277.workers.dev`. No aceptes cambiar a Workers Paid ni actives R2. No se deben poner secretos en `wrangler.toml`, CSV, comandos con valores visibles ni en el repositorio. Al llegar a cuotas Free, algunas operaciones fallarán hasta el reinicio de la cuota.

## 2. Analizador (`analizador/cloudflare`)
```sh
cd analizador/cloudflare
# D1 ya creado y migrado en la cuenta de este proyecto.
npx wrangler deploy
```
Worker desplegado en `https://libreria-analizador-api.yoposisi277.workers.dev`; el secreto `POS_INTEGRATION_TOKEN` ya está configurado. No repitas `d1 create` ni las migraciones. Se omite `GEMINI_API_KEY` para evitar cargos: el vendedor puede usar el ingreso manual; el análisis con Gemini queda desactivado. Para actualizar el Worker, usa `npx wrangler deploy`. Luego:
1. Crear usuarios en una terminal interactiva; el script oculta la contraseña:
   `node scripts/provision-user.mjs --database libreria-analizador --remote --username admin --role Administrador`
   y otro con `--username vendedor1 --role Vendedor`.
2. El catálogo remoto actual es de prueba, con stock simulado. No hacer ventas reales con él. Cuando exista una fuente verificada, sustituir el conjunto de prueba mediante una operación de limpieza/importación aprobada; el importador exige stock explícito y no debe inventarse.
3. Comprobar: `node scripts/smoke-remote.mjs https://TU-ANALIZADOR.workers.dev`.

## 3. POS (`pos/cloudflare`)
```sh
cd pos/cloudflare
# D1 ya creado y migrado en la cuenta de este proyecto.
npx wrangler deploy
```
Worker desplegado en `https://punto-aparte-pos.yoposisi277.workers.dev`. Los secretos `ANALYZER_API_URL` y `ANALYZER_API_TOKEN` ya están configurados para comunicarse con el analizador. No se configura R2: las promociones de imagen/video no se incluyen en el modo gratis; la pantalla cliente en vivo sigue disponible con bienvenida fija. Para actualizar el Worker, usa `npx wrangler deploy`.

Luego crea usuarios en terminal interactiva, por ejemplo `node scripts/provision-user.mjs admin "Administración" admin --remote` y `node scripts/provision-user.mjs caja1 "Nombre cajero" cashier --remote`. Crea categorías, marcas, proveedores y carga productos con stock inicial procedente de una fuente verificada. Comprueba con `node scripts/smoke-remote.mjs https://punto-aparte-pos.yoposisi277.workers.dev`.

## 4. Verificación manual pendiente (lo que los smoke tests no cubren)
1. Analizador: crear una cuenta Vendedor, ingresar una lista manualmente (Gemini no está configurado), revisar, cambiar un producto, generar la boleta y anotar el N° de ticket.
2. POS: buscar ese ticket; debe mostrar sus líneas. Cobrar; el ticket del analizador debe pasar a PAGADA (consultar su boleta).
3. Pantalla del cliente: abrirla con el botón «Abrir pantalla cliente» de la caja (con la sesión iniciada; abrir la URL directamente solo muestra el aviso de que hay que abrirla desde la caja). Agregar productos y comprobar que aparecen, que al cobrar sale el agradecimiento y que vuelve al reposo. Cerrar sesión y volver a entrar en la caja, y comprobar que al pulsar de nuevo el botón la pantalla recibe la sesión nueva.
4. Cortar internet en la pantalla del cliente y comprobar que muestra «Reconectando» y se recupera.
5. Cobrar con la pantalla del cliente apagada o desconectada: la venta debe completarse igual.

El POS y el analizador conservan D1 separados. La única conexión es el token servidor-a-servidor: el POS hace `GET /api/integracion/ordenes/{ticket}/` para leer el ticket y, después del cobro confirmado, `POST .../vendida/` con `venta_id`. Verifica primero un cobro de prueba controlado; no cargues inventario de demostración en producción.

## 5. Si algo falla
| Síntoma | Causa probable |
|---|---|
| El POS no encuentra tickets (503 o 401) | `ANALYZER_API_URL` o el token distinto en un lado; falta el secreto `POS_INTEGRATION_TOKEN` (el script de comprobación lo avisa) |
| Gemini responde 503 o 429 | Saturación o cuota del plan gratuito; el sistema reintenta 3 veces y ofrece el ingreso manual |
| La pantalla del cliente queda en «Reconectando» | El Durable Object no se creó (revisar la migración `v1` de `wrangler.toml` al desplegar) |

## 6. Decisiones tomadas
- La pantalla del cliente **exige sesión iniciada** (WebSocket; el token viaja como subprotocolo `pos-display`). La bienvenida fija no necesita almacenamiento de archivos.
- **Una sola caja** (una sala de pantalla por Worker).
- El **stock operativo real vivirá en la base D1 del POS**. Actualmente ambas D1 tienen el catálogo de prueba de 948 productos con stock ficticio, únicamente para las pruebas autorizadas; no se ha importado stock real.

## 7. Datos de prueba (solo local)
`pos/cloudflare/seed` y `analizador/cloudflare/seed` traen el catálogo de prueba con **stock simulado** (inventado). Se cargó una vez en las D1 remotas vacías con autorización explícita. No vuelvas a ejecutarlo en remoto: el SQL inserta filas y no es idempotente. Para nuevas pruebas locales, usa `--local`.

## 8. Preflight local realizado
- Migraciones locales aplicadas independientemente: POS 0001–0007 y analizador 0001–0003.
- `wrangler dev --local` arrancó ambos Workers en puertos separados; cada uno mantuvo su D1 y bindings independientes.
- Los dos scripts `smoke-remote.mjs` pasaron contra esos Workers con un token de prueba local compartido.
- Despliegue remoto completado: `libreria-analizador-api` y `punto-aparte-pos` están en `yoposisi277.workers.dev`; los smoke tests remotos pasaron y los secretos de integración quedaron configurados.
- En navegador local, el POS muestra el aviso de sesión de la pantalla cliente y el analizador carga su formulario de inicio de sesión; se corrigió la inclusión faltante de ReactDOM.
- `wrangler deploy --dry-run` generó correctamente los dos paquetes, incluido el Durable Object SQLite del POS, sin R2.
- Suites actuales: POS 68 pruebas Node + 17 de esquema SQLite; analizador 54 pruebas Node + 5 de esquema SQLite.

Las suites y smoke tests confirman el comportamiento local y las rutas remotas sin sesión. Todavía no se han probado sesiones reales, el ciclo completo de tickets ni los Durable Objects desde navegador; para eso faltan usuarios de prueba y la prueba manual. El catálogo remoto actual es ficticio y no debe usarse para operar.
