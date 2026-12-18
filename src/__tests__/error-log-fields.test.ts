import { test } from "node:test";
import assert from "node:assert/strict";
import { errorLogFields } from "../utils/retry";

test("los diagnósticos del bot omiten mensajes, cabeceras y datos de recibos", () => {
  const error = Object.assign(new Error("texto privado"), {
    status: 429, data: { monto: 42 }, headers: { authorization: "privado" },
  });
  assert.deepEqual(errorLogFields(error), { transient: true, lowBalance: false, status: 429 });
  assert.deepEqual(errorLogFields({ status: "privado" }), { transient: false, lowBalance: false });
  assert.deepEqual(errorLogFields(null), { transient: false, lowBalance: false });
});
