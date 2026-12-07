// Sirve un Worker (worker.fetch) por HTTP local para probar scripts que hablan con una URL real.
import http from "node:http";

export function servir(worker, env) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const trozos = [];
      for await (const trozo of req) trozos.push(trozo);
      const request = new Request(`http://127.0.0.1:${server.address().port}${req.url}`, {
        method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(trozos),
      });
      try {
        const respuesta = await worker.fetch(request, env);
        res.writeHead(respuesta.status, Object.fromEntries(respuesta.headers));
        res.end(Buffer.from(await respuesta.arrayBuffer()));
      } catch (error) { res.writeHead(500); res.end(String(error)); }
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}
