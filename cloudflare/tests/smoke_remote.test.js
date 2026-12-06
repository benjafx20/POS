import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import worker from "../src/worker.js";
import { servir } from "./helpers/http_bridge.js";

const correr = promisify(execFile);
const SCRIPT = new URL("../scripts/smoke-remote.mjs", import.meta.url).pathname;
const asset = (nombre) => fs.readFileSync(new URL(`../public/${nombre}`, import.meta.url), "utf8");
const statement = () => { const s = { bind: () => s, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true }) }; return s; };

test("el script de comprobación pasa contra el Worker del POS servido por HTTP", async () => {
  const env = {
    DB: { prepare: statement },
    ASSETS: {
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/customer-screen.html") return Response.redirect(new URL("/customer-screen", request.url), 307);
        const file = path === "/customer-screen" ? "customer-screen.html" : path.slice(1);
        return new Response(asset(file), { headers: { "content-type": "text/html" } });
      },
    },
    MEDIA: { head: async () => null, get: async () => null },
  };
  const { server, url } = await servir(worker, env);
  try {
    const { stdout } = await correr(process.execPath, [SCRIPT, url, "--skip-ws"]);
    assert.match(stdout, /Todo correcto\./);
    assert.match(stdout, /OK\s+GET \/api\/health/);
    assert.doesNotMatch(stdout, /FALLA/);
  } finally { server.close(); }
});

test("el script falla con código distinto de cero si algo protegido queda abierto o no responde", async () => {
  await assert.rejects(correr(process.execPath, [SCRIPT, "http://127.0.0.1:1", "--skip-ws"]), (error) => { assert.equal(error.code, 1); assert.match(error.stdout, /FALLA/); return true; });
  await assert.rejects(correr(process.execPath, [SCRIPT]), (error) => { assert.equal(error.code, 2); return true; });
});
