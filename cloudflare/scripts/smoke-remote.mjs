// Comprobación rápida de un Worker ya desplegado (o de `wrangler dev`). No necesita contraseñas ni secretos.
//   node scripts/smoke-remote.mjs https://TU-WORKER.workers.dev [--skip-ws]
// Verifica que el servicio responde, que lo protegido exige sesión y que lo público es público. No prueba flujos con sesión.
const [base, ...flags] = process.argv.slice(2);
if (!base || !/^https?:\/\//.test(base)) { console.error("Uso: node scripts/smoke-remote.mjs https://TU-WORKER.workers.dev [--skip-ws]"); process.exit(2); }
const root = base.replace(/\/+$/, "");
const resultados = [];
async function revisar(nombre, accion) {
  try { const detalle = await accion(); resultados.push([nombre, true, detalle ?? ""]); } catch (error) { resultados.push([nombre, false, error.message]); }
}
const pedir = (ruta, opciones = {}) => fetch(`${root}${ruta}`, { redirect: "manual", ...opciones });
const esperar = (respuesta, ...estados) => { if (!estados.includes(respuesta.status)) throw new Error(`respondió ${respuesta.status}, se esperaba ${estados.join(" o ")}`); return `HTTP ${respuesta.status}`; };

await revisar("GET /health/", async () => { const r = await pedir("/health/"); esperar(r, 200); return "ok"; });
await revisar("GET / (interfaz)", async () => { const r = await pedir("/"); esperar(r, 200); if (!(await r.text()).includes("root")) throw new Error("no es la interfaz"); return "HTML"; });
await revisar("GET /api/auth/yo/ sin sesión", async () => esperar(await pedir("/api/auth/yo/"), 401));
await revisar("GET /api/listas/productos/ exige sesión", async () => esperar(await pedir("/api/listas/productos/?q=lapiz"), 401));
await revisar("POST /api/listas/manual/ exige sesión", async () => esperar(await pedir("/api/listas/manual/", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), 401, 403));
await revisar("GET /api/admin/users exige sesión", async () => esperar(await pedir("/api/admin/users"), 401));
await revisar("API de integración exige el token del POS", async () => {
  const r = await pedir("/api/integracion/ordenes/T-0001/");
  if (r.status === 503) throw new Error("503: falta configurar el secreto POS_INTEGRATION_TOKEN");
  return esperar(r, 401);
});
console.log(resultados.map(([nombre, ok, detalle]) => `${ok ? "OK    " : "FALLA "} ${nombre} — ${detalle}`).join("\n"));
const fallos = resultados.filter(([, ok]) => !ok).length;
console.log(fallos ? `\n${fallos} comprobación(es) fallaron.` : "\nTodo correcto.");
process.exit(fallos ? 1 : 0);
