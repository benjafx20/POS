// Comprobación rápida de un Worker ya desplegado (o de `wrangler dev`). No necesita contraseñas ni secretos.
//   node scripts/smoke-remote.mjs https://TU-WORKER.workers.dev [--skip-ws]
// Verifica que el servicio responde y que la pantalla del cliente, las promociones y la administración exigen sesión. No prueba flujos con sesión.
const [base, ...flags] = process.argv.slice(2);
if (!base || !/^https?:\/\//.test(base)) { console.error("Uso: node scripts/smoke-remote.mjs https://TU-WORKER.workers.dev [--skip-ws]"); process.exit(2); }
const root = base.replace(/\/+$/, "");
const resultados = [];
async function revisar(nombre, accion) {
  try { const detalle = await accion(); resultados.push([nombre, true, detalle ?? ""]); } catch (error) { resultados.push([nombre, false, error.message]); }
}
const pedir = (ruta, opciones = {}) => fetch(`${root}${ruta}`, { redirect: "manual", ...opciones });
const esperar = (respuesta, ...estados) => { if (!estados.includes(respuesta.status)) throw new Error(`respondió ${respuesta.status}, se esperaba ${estados.join(" o ")}`); return `HTTP ${respuesta.status}`; };

await revisar("GET /api/health", async () => { const r = await pedir("/api/health"); esperar(r, 200); if ((await r.json()).ok !== true) throw new Error("ok distinto de true"); return "ok"; });
await revisar("GET /customer-screen.html (pública)", async () => {
  const url = new URL("/customer-screen.html", `${root}/`);
  const r = await fetch(url, { redirect: "follow" });
  if (new URL(r.url).origin !== url.origin) throw new Error("la pantalla redirigió a otro origen");
  esperar(r, 200);
  if (!(await r.text()).includes("screen-announcer")) throw new Error("no es la pantalla del cliente");
  return "HTML";
});
await revisar("GET /api/promotions exige sesión", async () => esperar(await pedir("/api/promotions"), 401));
await revisar("GET /api/promotions/admin exige sesión", async () => esperar(await pedir("/api/promotions/admin"), 401));
await revisar("POST /api/display/state exige sesión", async () => esperar(await pedir("/api/display/state", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "reposo" }) }), 401));
await revisar("GET /media/… inexistente", async () => esperar(await pedir("/media/00000000-0000-4000-8000-000000000000/" + "f".repeat(32) + ".png"), 404));
if (flags.includes("--skip-ws") || typeof WebSocket === "undefined") resultados.push(["WebSocket /api/display/ws sin sesión", true, "omitido (--skip-ws o sin WebSocket global; requiere Node 22)"]);
else await revisar("WebSocket /api/display/ws sin sesión es rechazado", () => new Promise((resolve, reject) => {
  const socket = new WebSocket(root.replace(/^http/, "ws") + "/api/display/ws");
  const limite = setTimeout(() => { socket.close(); resolve("sin mensajes en 5 s"); }, 5000);
  socket.addEventListener("open", () => { clearTimeout(limite); socket.close(); reject(new Error("la pantalla acepta conexiones sin sesión")); });
  socket.addEventListener("message", () => { clearTimeout(limite); socket.close(); reject(new Error("la pantalla entregó el estado sin sesión")); });
  socket.addEventListener("error", () => { clearTimeout(limite); resolve("conexión rechazada"); });
  socket.addEventListener("close", () => { clearTimeout(limite); resolve("conexión cerrada"); });
}));
console.log(resultados.map(([nombre, ok, detalle]) => `${ok ? "OK    " : "FALLA "} ${nombre} — ${detalle}`).join("\n"));
const fallos = resultados.filter(([, ok]) => !ok).length;
console.log(fallos ? `\n${fallos} comprobación(es) fallaron.` : "\nTodo correcto.");
process.exit(fallos ? 1 : 0);
