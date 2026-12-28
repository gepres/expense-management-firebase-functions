import assert from "node:assert/strict";
import { test } from "node:test";
import { isExtractionError, parseReceipt } from "@gastos/expense-ai";
import { localStamp, mergeReceipt } from "../utils/gastos-input";

const now = new Date("2026-12-28T23:41:00Z");
const photo = (fecha: string, comment = "", sent = now) =>
  mergeReceipt(comment, { descripcion: "Suscripción", monto: 25.90, fecha }, sent);

test("martes 22 a las 9:20 pm conserva el día del cargo, aunque se envíe el 28", () => {
  const data = parseReceipt(JSON.stringify({ monto: 25.90, fecha: "Mar 22 Dic", hora: "21:20:00" }),
    { literalDate: true });
  assert.ok(data && !isExtractionError(data));
  const result = photo(data.fecha + " " + data.hora, "Video");
  assert.equal(result.invalid, false);
  assert.equal(result.description, "Video");
  assert.equal(result.amount, 25.90);
  assert.equal(result.date, "2026-12-23T02:20:00.000Z");
  assert.equal(localStamp(result.date), "22/12/2026 21:20 (Perú)");
});

test("formatos bancarios con y sin año, separadores, tildes y reloj de 12 o 24 horas", () => {
  for (const value of ["Mar 22 Dic | 9:20 pm", "22 dic. 21:20", "MAR. 22 DIC. · 9:20 p. m.",
    "martes, 22 de diciembre de 2026 21:20:00", "22/12 21:20", "22-12-26 21:20",
    "2026-12-22T21:20:00", "22 dic 2026 21:20", "Mar 22 Dic 1 9:20 pm", "22.12.2026 21:20"]) {
    assert.equal(photo(value).date, "2026-12-23T02:20:00.000Z", value);
  }
  assert.equal(photo("Mié 23 Dic 12:05 am").date, "2026-12-23T05:05:00.000Z");
  assert.equal(photo("22 Mar 12:30 pm").date, "2026-03-22T17:30:00.000Z");
  assert.equal(photo("22 dic 2025 21:20").date, "2025-12-23T02:20:00.000Z");
});

test("el año se resuelve respecto del envío en Perú, también al cambiar de año", () => {
  const jan = new Date("2027-01-02T04:00:00Z");
  assert.equal(photo("Mar 22 Dic 21:20", "", jan).date, "2026-12-23T02:20:00.000Z");
  assert.equal(photo("31 dic 23:15", "", new Date("2027-01-01T04:20:00Z")).date, "2027-01-01T04:15:00.000Z");
  assert.equal(photo("29 feb 2024 10:15").date, "2024-02-29T15:15:00.000Z");
});

test("no se propone hoy cuando solo hay hora, la fecha es imposible o contradice el día de semana", () => {
  for (const value of ["", "21:20:00", "Lun 22 Dic 21:20", "31 feb 21:20", "29 feb 2026", "22 xxx 21:20",
    "2026-02-30 15:00", "22 dic 27:05", "22 dic 18:75", "22 dic 21:20:89"]) {
    assert.equal(photo(value).invalid, true, value);
  }
});

test("el comentario corrige solo la parte indicada sin perder la otra", () => {
  const image = "Mar 22 Dic 21:20";
  const corrected = photo(image, "Suscripción el 21/12/2026");
  assert.equal(corrected.date, "2026-12-22T02:20:00.000Z");
  assert.match(corrected.conflict, /fecha escrita/i);
  assert.equal(photo(image, "Suscripción a las 8:00 pm").date, "2026-12-23T01:00:00.000Z");
  assert.equal(photo("21:20:00", "Suscripción el 22/12/2026").date, "2026-12-23T02:20:00.000Z");
  assert.equal(photo("Lun 22 Dic 21:20", "Suscripción el 22/12/2026 a las 8:15pm").invalid, false);
});
