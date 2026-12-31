import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { tokenLimit } from "../services/quota.service";

const day = 24 * 60 * 60 * 1000;
const promo = { role: "promocional", promoExpiresAt: Timestamp.fromMillis(Date.now() + day) };
const ended = { role: "promocional", promoExpiresAt: Timestamp.fromMillis(Date.now() - day) };
const panel = { standardTokens: 10000, promocionalTokens: 30000, proTokens: 200000 };

test("el bot usa los límites guardados en el panel", () => {
  assert.equal(tokenLimit({ role: "standard" }, panel, undefined), 10000);
  assert.equal(tokenLimit(promo, panel, undefined), 30000);
  assert.equal(tokenLimit({ role: "pro" }, panel, undefined), 200000);
  assert.equal(tokenLimit({ role: "admin" }, panel, undefined), Infinity);
});

test("una promoción vencida o una cuenta sin rol usan el límite standard", () => {
  assert.equal(tokenLimit(ended, panel, undefined), 10000);
  assert.equal(tokenLimit({}, panel, undefined), 10000);
  assert.equal(tokenLimit(undefined, panel, undefined), 10000);
});

test("los tokens extra del mes se suman al límite", () => {
  assert.equal(tokenLimit({ role: "pro" }, panel, { bonusTokens: 5000 }), 205000);
  assert.equal(tokenLimit(promo, panel, { bonusTokens: -1 }), 30000);
});

test("sin límites guardados valen los mismos valores que en la API", () => {
  const names = ["AI_QUOTA_STANDARD_TOKENS", "AI_QUOTA_PROMOCIONAL_TOKENS", "AI_QUOTA_PRO_TOKENS"];
  const saved = names.map((name) => process.env[name]);
  names.forEach((name) => delete process.env[name]);
  try {
    assert.equal(tokenLimit({ role: "standard" }, undefined, undefined), 100000);
    assert.equal(tokenLimit(promo, undefined, undefined), 80000);
    assert.equal(tokenLimit({ role: "pro" }, { proTokens: "abc" }, undefined), 2000000);
    assert.equal(tokenLimit({ role: "standard" }, { standardTokens: 0 }, undefined), 0);
    process.env.AI_QUOTA_PROMOCIONAL_TOKENS = "50000";
    assert.equal(tokenLimit(promo, undefined, undefined), 50000);
  } finally {
    names.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
  }
});
