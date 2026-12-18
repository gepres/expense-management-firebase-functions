import { test } from "node:test";
import assert from "node:assert/strict";
import { catalogPayment, pickMethod, askMethod, listedMethod } from "../services/payment-catalog";
import { choiceCommand } from "../utils/bot-buttons";

const credit = { id: "mi-visa-44", nombre: "Tarjeta de Crédito" };
const debit = { id: "tarjeta_debito", nombre: "Tarjeta de Débito" };
const custom = { id: "metodo-personal", nombre: "Tarjeta de crédito BBVA" };
const cash = { id: "efectivo", nombre: "Efectivo" };
const catalog = [credit, debit, cash, { id: "yape", nombre: "Yape" }];
const cards = [credit, debit];

test("respeta los identificadores del usuario y detecta tarjeta sin inventar su modalidad", () => {
  assert.deepEqual(catalogPayment("15 con tarjeta", catalog).options, cards);
  assert.deepEqual(catalogPayment("15 con tarjeta", [debit]).options, [debit]);
  assert.deepEqual(catalogPayment("15 con tarjeta", [cash]).options, []);
  assert.deepEqual(catalogPayment("15 con tarjeta", []).options, []);
  assert.deepEqual(catalogPayment("15 con tarjeta", catalog, undefined, "credit").options, [credit]);
  assert.deepEqual(catalogPayment("15 con tarjeta", [credit], undefined, "debit").options, []);
  assert.deepEqual(catalogPayment("15 comida", catalog, undefined, "credit", "tarjeta").options, [credit]);
});

test("reconoce puntuación, acentos, identificadores de IA y nombres personalizados", () => {
  for (const text of ["pagué con tarjeta de CREDITO.", "25 crédito", "25 tarjeta credito", "tarjeta_crédito"]) {
    assert.deepEqual(catalogPayment(text, catalog, "yape").options, [credit]);
  }
  assert.deepEqual(catalogPayment("foto", catalog, "tarjeta_debito").options, [debit]);
  assert.deepEqual(catalogPayment("con tarjeta de credito bbva", [...catalog, custom]).options, [custom]);
  assert.deepEqual(catalogPayment("con tarjeta o yape", catalog).options.length, 3);
  assert.ok(catalogPayment("con crédito", catalog, "yape", "debit").warning);
});

test("impide que una pista desconocida, una preferencia eliminada o un alias falso cambien el bolsillo", () => {
  assert.deepEqual(catalogPayment("taxi", catalog, "no disponible").options, []);
  assert.deepEqual(catalogPayment("taxi", catalog, undefined, undefined, "borrado").options, []);
  assert.deepEqual(catalogPayment("pago en efectivo", [{ id: "otro", nombre: "Efectivo" }]).options, []);
  assert.deepEqual(catalogPayment("del bolsillo", catalog, "yape").options, [cash]);
  assert.deepEqual(catalogPayment("yapear", catalog).options, [cash]);
});

test("una opción antigua, sin nombre o desactivada no aparece en el catálogo", () => {
  const doc = (data: object | undefined) =>
    ({ id: "real", data: () => data } as unknown as FirebaseFirestore.DocumentSnapshot);
  for (const d of [undefined, { nombre: "  " }, { ...credit, activo: false }, { ...credit, status: "archived" }]) {
    assert.equal(listedMethod(doc(d)), null);
  }
  assert.deepEqual(listedMethod(doc(credit)), { id: "real", nombre: credit.nombre });
  assert.equal(listedMethod(doc({ ...credit, userId: "otro" }), "usuario"), null);
});

test("botones y respuestas numéricas eligen una opción única y no confirman directamente", () => {
  const key = "a".repeat(24);
  assert.equal(pickMethod("1", cards), credit);
  assert.equal(pickMethod("débito", cards), debit);
  assert.equal(pickMethod("crédito", [...cards, custom]), undefined);
  assert.equal(pickMethod("0", cards), undefined);
  assert.equal(pickMethod("4", cards), undefined);
  const prompt = askMethod(cards, key, "12 comida");
  assert.deepEqual(prompt.choices.map((c) => c.title), ["Tarjeta de Crédito", "Tarjeta de Débito"]);
  assert.equal(askMethod([custom], key, "12 comida").choices[0].title, "Opción 1");
  const similar = askMethod([credit, { id: "otra", nombre: "Tarjeta de credito" }], key, "12 comida");
  assert.deepEqual(similar.choices.map((c) => c.title), ["Opción 1", "Opción 2"]);
  assert.ok(prompt.choices.every((c) => choiceCommand(c.id) === c.id && c.title.length <= 20));
  assert.equal(choiceCommand("gd_pay_0_" + key), null);
  assert.deepEqual(askMethod(catalog, key, "12 comida").choices, []);
});
