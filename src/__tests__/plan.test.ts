import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { hasPlan, planEnded } from "../services/plan";

test("el bot aplica la misma regla de plan que la API al vincular", () => {
  const now = Date.parse("2026-12-31T12:00:00Z");
  const at = (ms: number) => Timestamp.fromMillis(now + ms);
  assert.ok(hasPlan({ role: "pro" }, now));
  assert.ok(hasPlan({ role: "admin" }, now));
  assert.ok(hasPlan({ role: "promocional", promoExpiresAt: at(1000) }, now));
  assert.ok(hasPlan({ role: "promocional", promoExpiresAt: "2027-01-05T00:00:00Z" }, now));
  assert.ok(!hasPlan({ role: "promocional", promoExpiresAt: at(0) }, now));
  assert.ok(!hasPlan({ role: "promocional", promoExpiresAt: at(-1000) }, now));
  for (const promoExpiresAt of [undefined, null, "", "mañana"]) {
    assert.ok(!hasPlan({ role: "promocional", promoExpiresAt }, now), String(promoExpiresAt));
  }
  assert.ok(!hasPlan({ role: "standard", promoExpiresAt: at(1000) }, now));
  assert.ok(!hasPlan({}, now));
});

test("el aviso explica que no se guardó nada y cómo recuperar el plan", () => {
  const original = process.env.WEBAPP_URL;
  process.env.WEBAPP_URL = "https://example.test/cuentas";
  try {
    assert.match(planEnded(), /no guardé este mensaje/);
    assert.ok(planEnded().includes("https://example.test/configuracion?tab=perfil"));
  } finally {
    if (original === undefined) delete process.env.WEBAPP_URL;
    else process.env.WEBAPP_URL = original;
  }
});
