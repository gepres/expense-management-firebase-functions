import { test } from "node:test";
import { strict as assert } from "node:assert";
import { resolveRoute, readRouting, transcriptionOptions, claudeOptions } from "../config/models";
import { catalogPayment } from "../services/payment-catalog";
import { answerText } from "../services/anthropic.service";
import { estimateCostUsd } from "../services/usage.service";

test("la configuración del panel controla las cuatro rutas del bot", () => {
  const state = readRouting({ choices: { wa_vision: "claude-haiku-4-5" } });
  assert.equal(resolveRoute("wa_vision", state).model, "claude-haiku-4-5");
  assert.equal(resolveRoute("wa_primary", state).model, "claude-sonnet-5-5");
  assert.equal(resolveRoute("wa_transcribe", state).model, "gpt-transcribe");
  assert.deepEqual(claudeOptions(resolveRoute("wa_helper", state).model).output_config, { effort: "low" });
});

test("lee solo la respuesta de Claude y admite bloques de texto fragmentados", () => {
  assert.equal(answerText([{ type: "thinking" }, { type: "text", text: "{\"monto\":" },
    { type: "text", text: "35.90}" }]), "{\"monto\":35.90}");
  assert.equal(answerText([{ type: "redacted_thinking" }]), "");
});

test("GPT-Transcribe recibe español y vocabulario local, el modelo anterior usa language", () => {
  const opts = transcriptionOptions("gpt-transcribe");
  assert.deepEqual(opts.languages, ["es"]);
  assert.ok(opts.keywords?.includes("Yape"));
  assert.ok(opts.keywords?.includes("Plin"));
  assert.equal("language" in opts, false);
  const prev = transcriptionOptions("gpt-4o-mini-transcribe");
  assert.equal(prev.language, "es");
  assert.equal("languages" in prev || "keywords" in prev, false);
});

test("la estimación de consumo diferencia texto, imagen y audio", () => {
  const common = { scope: "user", feature: "test", provider: "anthropic",
    inputTokens: 1000, outputTokens: 1000 } as const;
  assert.equal(estimateCostUsd({ ...common, model: "claude-sonnet-5-5" }), 0.012);
  assert.equal(estimateCostUsd({ ...common, model: "claude-haiku-5-5" }), 0.0006);
  assert.equal(estimateCostUsd({ ...common, model: "claude-haiku-5-5", inputTokens: 110000 }), 0.0575);
  assert.equal(estimateCostUsd({ ...common, model: "gpt-transcribe", provider: "openai",
    unitType: "audio_seconds", units: 60 }), 0.0045);
});

test("la puntuación del dictado no modifica el método de pago", () => {
  for (const [text, method] of [
    ["Gasté 25 soles en almuerzo con Yape.", "yape"],
    ["El taxi con Plin, por favor.", "plin"],
    ["Gasté 5 con tarjeta!", "tarjeta"],
    ["Cena (efectivo).", "efectivo"],
  ]) {
    const option = { id: method, nombre: method };
    const result = catalogPayment(text, [option]);
    assert.equal(result.source, "text");
    assert.deepEqual(result.options, [option]);
  }
  const catalog = [{ id: "yape", nombre: "Yape" }, { id: "efectivo", nombre: "Efectivo" }];
  assert.equal(catalogPayment("almuerzo con Yape.", catalog, "efectivo").options[0].id, "yape");
  assert.equal(catalogPayment("el almuerzo.", []).source, "fallback");
  assert.equal(catalogPayment("yapear.", []).source, "fallback");
});
