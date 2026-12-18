// Ejecutar desde la raíz de gastos-firebase-functions. Genera el paquete
// independiente de diagnóstico en una carpeta nueva. No despliega ni lee .env.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";

const stage = mkdtempSync(join(tmpdir(), "gastos-meta-check-"));
const build = join(stage, "build");
const target = join(stage, "receiver");
const lock = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
execFileSync(process.execPath, [
  "node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--outDir", build,
  "--sourceMap", "false", "--removeComments", "true",
], { stdio: "inherit", windowsHide: true });

const main = "scripts/meta-webhook-test.js";
for (const name of [main, "utils/meta-webhook.js", "utils/media-types.js"]) {
  const js = readFileSync(join(build, name), "utf8");
  if (/META_ACCESS_TOKEN|firebase-admin|TWILIO_/.test(js)) {
    throw new Error("El receptor de prueba debe seguir aislado del bot.");
  }
  mkdirSync(dirname(join(target, name)), { recursive: true });
  copyFileSync(join(build, name), join(target, name));
}
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
save(join(target, "package.json"), {
  name: "gastos-gepres-meta-webhook-check", private: true, version: "1.0.0", main,
  engines: { node: "22" },
  dependencies: {
    "firebase-admin": lock["node_modules/firebase-admin"].version,
    "firebase-functions": lock["node_modules/firebase-functions"].version,
  },
});
save(join(stage, "firebase.json"), {
  functions: [{
    source: "receiver", codebase: "gastos-meta-check",
    ignore: ["node_modules", ".git", ".env*", ".secret*", "*.log", "**/*.log"],
  }],
});
console.log(stage);
