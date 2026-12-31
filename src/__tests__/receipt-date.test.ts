import assert from "node:assert/strict";
import { test } from "node:test";
import { isExtractionError, parseReceipt } from "@gastos/expense-ai";
import { localStamp, mergeReceipt, missingDateNotice } from "../utils/gastos-input";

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
  for (const value of ["21:20:00", "Lun 22 Dic 21:20", "31 feb 21:20", "29 feb 2026", "22 xxx 21:20",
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

test("vouchers con la fecha pegada, el mes delante o en inglés y restos junto a la hora", () => {
  for (const value of ["22DIC26 21:20", "22DIC2026 21:20:00", "22dic 21:20", "DIC 22, 2026 21:20:00",
    "Dec 22, 2026 9:20 PM", "22 Dec 2026 21:20", "Tue, Dec 22 2026 21:20", "22 dic. 2026 - 09:20 pm",
    "22 dic. 2026 - 21:20:00", "Martes, 22 Diciembre 2026 – 09:20 p.m.", "22/12/2026 - 21:20", "22 dic 21:20 hrs",
    "22/12/2026 21:20:00h", "Fecha: 22/12/2026 Hora: 21:20"]) {
    assert.equal(photo(value).date, "2026-12-23T02:20:00.000Z", value);
  }
  assert.equal(photo("15 Aug 2026 10:00").date, "2026-08-15T15:00:00.000Z");
  assert.equal(photo("January 5, 2026 10:00").date, "2026-01-05T15:00:00.000Z");
  assert.equal(photo("Mar 22, 2026 10:00").date, "2026-03-22T15:00:00.000Z");
});

test("«Hoy» o «Ayer» junto a una fecha no la sustituyen, porque dependen del día de la captura", () => {
  assert.equal(photo("Hoy, 28 dic 9:20 am").date, "2026-12-28T14:20:00.000Z");
  assert.equal(photo("Hoy, 27 dic 9:20 am").date, "2026-12-27T14:20:00.000Z");
  assert.equal(photo("Ayer 9:20 pm").date, "2026-12-28T02:20:00.000Z");
});

test("los formatos nuevos mantienen el rechazo de fechas imposibles, ambiguas o contradictorias", () => {
  for (const value of ["31FEB26 21:20", "22XYZ26 21:20", "Mon, Dec 22 2026 21:20", "Mar 22 21:20", "12/22/2026 21:20",
    "DIC 2026 21:20", "32 Dec 2026", "Lun 22 2026 21:20", "22 dic 25:10 hrs", "22 dic 23 dic 21:20"]) {
    assert.equal(photo(value).invalidDate, true, value);
  }
});

test("una foto sin ninguna fecha propone el día del envío y lo avisa", () => {
  for (const value of ["", " ", "-"]) {
    const result = photo(value, "taxi");
    assert.equal(result.invalid, false, value);
    assert.equal(result.date, "2026-12-28T23:41:00.000Z");
    assert.equal(result.missingDate, true);
    assert.ok(result.conflict.includes(missingDateNotice));
  }
  // La hora visible se conserva si ya pasó. 21:20 todavía no llega a las 18:41 del envío.
  assert.equal(photo("10:15:00").date, "2026-12-28T15:15:00.000Z");
  assert.equal(photo("21:20:00").invalidDate, true);
  assert.equal(photo("", "taxi a las 8:00 pm").invalidDate, true);
});

test("el aviso no aparece si la fecha está en la foto o en el comentario, ni sustituye a una dudosa", () => {
  for (const result of [photo("22 dic 21:20"), photo("", "taxi el 22/12/2026"), photo("", "taxi hoy")]) {
    assert.equal(result.invalid, false);
    assert.equal(result.missingDate, false);
    assert.equal(result.conflict, "");
  }
  for (const value of ["no visible", "31 feb", "22 xxx", "??/12/2026"]) {
    assert.equal(photo(value).invalidDate, true, value);
  }
});
