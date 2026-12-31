import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyExpense } from "@gastos/expense-ai";
import type { Category } from "../types";
import { mergeReceipt } from "../utils/gastos-input";
import { alternativeFor, labelsFor, previewExpense, receiptDescription, searchWords } from "../utils/expense-review";
import { choiceCommand, confirmChoices } from "../utils/bot-buttons";
import { pickOption, showMenu, startMenu, turnPage } from "../services/classification-menu";

const food = { id: "calle", nombre: "Comida callejera", suggestions_ideas: ["PFC", "anticucho"] };
const categories: Category[] = [
  { id: "alimentacion", nombre: "Alimentos", subcategorias: [
    { id: "delivery", nombre: "Delivery", suggestions_ideas: ["Rappi"] }, food,
  ] },
  { id: "transporte", nombre: "Transporte", subcategorias: [{ id: "bus", nombre: "Colectivo" }] },
  { id: "otros", nombre: "Otros" },
];
const receipt = {
  descripcion: "Compra", monto: 8, fecha: "2026-12-17 22:19", moneda: "PEN",
  comercio: "Rappi", metodoPago: "plin",
};

async function classify(input: string, cats = categories) {
  return classifyExpense({ description: searchWords(input), llmCategoryHint: "otros" }, {
    getCategories: async () => cats,
    getHistory: async () => [],
    llmClassify: async () => null,
  });
}

test("la foto con comentario de comida gana al comercio y al pago, con o sin coma", async () => {
  for (const phrase of ["Comida callejera, pague con plin", "Comida callejera pagué con Plin"]) {
    const m = mergeReceipt(phrase, receipt);
    const c = await classify(m.classificationText);
    assert.equal(m.comment, "Comida callejera");
    assert.equal(m.payment, "plin");
    assert.equal(m.amount, 8);
    assert.equal(c.categoria, "alimentacion");
    assert.equal(c.subcategoria, "calle");
    assert.equal(c.matchedLevel, "subcategory");
  }
});

test("transporte con comas conserva el concepto tanto por nombre como por sugerencia", async () => {
  for (const sub of [{ id: "bus", nombre: "Colectivo" },
    { id: "publico", nombre: "Transporte público", suggestions_ideas: ["colectivo"] }]) {
    const cats = [{ ...categories[1], subcategorias: [sub] }, ...categories.slice(2)];
    for (const comma of [",", ""]) {
      const m = mergeReceipt("Transporte" + comma + " colectivo" + comma + " pague con plin", receipt);
      const c = await classify(m.classificationText, cats);
      assert.equal(c.categoria, "transporte");
      assert.equal(c.subcategoria, sub.id);
      assert.equal(m.payment, "plin");
      if (comma) assert.equal(receiptDescription(m.description, "Transporte", c.matchedTerm), "Colectivo");
    }
  }
  assert.equal(receiptDescription("Transporte, colectivo al centro", "Transporte", "colectivo"), "Colectivo al centro");
  const detail = "Viaje, colectivo al centro";
  assert.equal(receiptDescription(detail, "Transporte", "colectivo"), detail);
});

test("sin concepto escrito, se conserva la descripción y se busca también en el comercio", async () => {
  for (const message of ["", "pagué con plin", "con Plin.", "8 soles, plin", "pago por Plin"]) {
    const m = mergeReceipt(message, receipt);
    assert.equal(m.comment, "");
    assert.equal(m.description, "Compra");
    assert.equal((await classify(m.classificationText)).subcategoria, "delivery");
  }
  const blank = mergeReceipt("", { ...receipt, descripcion: "" });
  assert.equal(blank.description, "Rappi");
  const c = mergeReceipt("35,90 anticucho, con yape", receipt);
  assert.equal(c.amount, 35.9);
  assert.equal(c.description, "anticucho");
  assert.match(c.conflict, /8.00/);
  assert.match(c.conflict, /plin/);
});

test("la puntuación de audio y texto no elimina etiquetas ni permite coincidencias parciales", async () => {
  for (const t of ["Gasté 15 en anticucho.", "15 anticucho, con plin", "¡PFC!", "(comida callejera)"]) {
    assert.equal((await classify(t)).subcategoria, "calle");
  }
  assert.equal((await classify("15 supermercadoPFC")).subcategoria, null);
});

test("dos rutas directas en el comentario requieren revisión, sin mezclar el comercio de la foto", async () => {
  const text = "PFC Rappi";
  assert.equal(alternativeFor(text, categories, await classify(text)), "Alimentos → Comida callejera");
  assert.equal(alternativeFor("PFC", categories, await classify("PFC")), "");
});

test("la vista previa conserva datos, advertencias y nombres en lugar de identificadores", () => {
  const preview = previewExpense({
    userId: "u", categoria: "alimentacion", subcategoria: "calle", descripcion: "Anticucho",
    monto: 8, moneda: "PEN", fecha: "2026-12-18T03:19:00Z", metodoPago: "plin",
    recurrente: false, reimbursementStatus: "pending",
  }, {
    account: "Sueldo", ...labelsFor(categories, "alimentacion", "calle"), merchant: "Puesto", warnings: ["Revisar"],
  }, "Plin");
  for (const label of ["Sueldo", "PEN 8.00", "Anticucho", "17/12/2026 22:19 (Perú)", "Alimentos",
    "Comida callejera", "Plin (banco)", "Puesto", "⚠️ Revisar"]) assert.ok(preview.includes(label));
  assert.ok(!preview.includes("alimentacion"));
});

test("la selección rechaza botones caducados o mal formados y permite listas largas y nombres repetidos", () => {
  const key = "a".repeat(24);
  assert.equal(confirmChoices(key, true).length, 3);
  assert.equal(confirmChoices(key).length, 2);
  for (const opt of confirmChoices(key, true)) assert.equal(choiceCommand(opt.id), opt.id);
  assert.equal(choiceCommand("gd_pick_4_" + key), null);
  assert.equal(choiceCommand("gd_class_old"), null);
  const same = startMenu(Array.from({ length: 11 }, (_, i) => ({ id: String(i), nombre: "Rubro" })));
  assert.equal(pickOption(same, "Rubro"), undefined);
  assert.equal(pickOption(same, "11"), same.options[10]);
  assert.equal(pickOption(same, "12"), undefined);
  assert.equal(showMenu(same, key).choices.length, 0);
  const subs = startMenu([food], { id: "a", nombre: "Alimentos" });
  assert.equal(pickOption(subs, "sin subcategoria")?.id, "");
  for (const opt of showMenu(subs, key).choices) assert.equal(choiceCommand(opt.id), opt.id);
});

test("cambiar la categoría muestra todas las subcategorías en un solo mensaje", () => {
  const key = "a".repeat(24);
  const names = ["Agua", "Cable", "Gas", "Internet", "Luz", "Mantenimiento", "Streaming", "Teléfono"];
  const subs = startMenu(names.map((nombre) => ({ id: nombre, nombre })), { id: "servicios", nombre: "Servicios" });
  const { message } = showMenu(subs, key);
  names.forEach((name, i) => assert.ok(message.includes((i + 1) + ". " + name)));
  assert.ok(message.includes("9. Sin subcategoría"));
  assert.ok(!message.includes("*más*"));
  assert.equal(pickOption(subs, "9")?.id, "");
});

test("un catálogo muy grande se reparte en páginas que avisan cuántas opciones faltan", () => {
  const key = "a".repeat(24);
  const long = Array.from({ length: 95 }, (_, i) => (
    { id: "s" + i, nombre: String(i).padStart(3, "0") + "x".repeat(90) }));
  const first = startMenu(long, { id: "a", nombre: "y".repeat(300) });
  const seen: string[] = [];
  let menu: typeof first | null = first;
  while (menu) {
    const { message } = showMenu(menu, key);
    assert.ok(message.length <= 4096, "WhatsApp partiría la página");
    seen.push(...(message.match(/^\d+\. /gm) ?? []));
    menu = turnPage(menu, "más");
  }
  assert.deepEqual(seen, first.options.map((_, i) => (i + 1) + ". "));
  assert.match(showMenu(first, key).message, /Opciones que faltan: 56\. Escribe \*más\*/);
  assert.equal(pickOption(first, "41"), undefined);
  const next = turnPage(first, "más")!;
  assert.equal(pickOption(next, "41"), next.options[40]);
  assert.equal(turnPage(next, "anterior")?.start, 0);
  // Borrador abierto antes del cambio, con páginas de ocho.
  assert.equal(turnPage({ ...first, start: 8 }, "anterior")?.start, 0);
});
