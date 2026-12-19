import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

// Importar el módulo como hace Firebase al descubrir funciones. Sin credenciales ni red.
function bindings(provider: string) {
  const script = `
    const all = require("./lib/index.js");
    const out = {};
    for (const [name, fn] of Object.entries(all)) {
      out[name] = (fn.__endpoint?.secretEnvironmentVariables || []).map(s => s.key).sort();
    }
    process.stdout.write(JSON.stringify(out));
  `;
  return JSON.parse(execFileSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    env: {
      ...process.env,
      GCLOUD_PROJECT: "demo-gastos-bindings",
      FIREBASE_CONFIG: JSON.stringify({ projectId: "demo-gastos-bindings" }),
      WHATSAPP_PROVIDER: provider,
    },
  })) as Record<string, string[]>;
}

test("el entorno de producción solo contiene los cuatro parámetros públicos", () => {
  const env = parseEnv(readFileSync(".env.expense-app-gepres", "utf8"));
  assert.deepEqual({ ...env }, {
    WHATSAPP_PROVIDER: "meta",
    WEBAPP_URL: "https://expense-app-gepres.web.app/cuentas",
    BACKEND_BASE_URL: "https://expense-management-nestjs.vercel.app/api",
    TZ: "America/Lima",
  });
});

test("el identificador privado se vincula solo a las tres funciones de Meta", () => {
  const meta = bindings("meta");
  const users = Object.keys(meta).filter((fn) => meta[fn].includes("META_PHONE_NUMBER_ID")).sort();
  assert.deepEqual(users, ["metaWebhook", "processWhatsAppQueue", "reprocessPendingQueue"]);
  assert.deepEqual(meta.metaWebhook, ["META_APP_SECRET", "META_PHONE_NUMBER_ID", "META_VERIFY_TOKEN"]);
  for (const name of ["processWhatsAppQueue", "reprocessPendingQueue"]) {
    assert.ok(meta[name].includes("META_ACCESS_TOKEN"));
    assert.ok(!meta[name].some((key) => key.startsWith("TWILIO_")));
  }
});

test("el smoke de Twilio no depende de secretos de Meta", () => {
  const smoke = bindings("twilio");
  assert.deepEqual(smoke.metaWebhook, []);
  assert.ok(smoke.processWhatsAppQueue.includes("TWILIO_AUTH_TOKEN"));
  assert.ok(Object.values(smoke).flat().every((key) => !key.startsWith("META_")));
});
