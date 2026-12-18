import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { buildOnboarding, buildHelpMenu } from "../config/help";
import { Choice, choiceCommand, confirmChoices, menuChoices } from "../utils/bot-buttons";
import { localStamp, mergeReceipt, readInput, readMovement, readWhen, splitBalances } from "../utils/gastos-input";
import { MessageParser } from "../utils/message-parser";
import { metaQueueItems } from "../utils/meta-webhook";
import { sendMetaMessage } from "../services/meta.service";
import { ChatActionService } from "../services/chat-action.service";
import { paymentPreference } from "../services/gastos-chat";
import { WhatsAppQueueDocument } from "../types";

const now = new Date("2026-12-16T02:15:00Z");

test("bienvenida, Gastos y entradas del menú", () => {
  assert.match(buildOnboarding("Ana G", true), /Ana!.*Gepres Design/);
  assert.match(buildOnboarding(), /Gastos/);
  assert.match(buildHelpMenu(), /ayuda movimientos/);
  assert.match(buildHelpMenu(), /ayuda mejoras/);
  assert.equal(paymentPreference({ id: "x" }), "efectivo");
  assert.equal(paymentPreference({ id: "x", whatsappExpenseMethod: "yape" }), "yape");
  assert.equal(paymentPreference({ id: "x", whatsappExpenseMethod: "mal" }), "efectivo");
});

test("importe al final, fecha corta y reloj de Lima", () => {
  const s = "gaste en comida 35.90 el 03-11-26 a las 8:14pm";
  const input = readInput(s, now);
  assert.deepEqual(MessageParser.parseExpenseFromText(s), { amount: 35.9, description: "comida" });
  assert.equal(input.date?.toISOString(), "2026-11-04T01:14:00.000Z");
  assert.equal(localStamp(input.date!.toISOString()), "03/11/2026 20:14 (Lima)");
  assert.equal(readWhen("ayer a las 12:00 am", now).date?.toISOString(), "2026-12-14T05:00:00.000Z");
  assert.equal(readWhen("hoy 12:45pm", now).date?.toISOString(), "2026-12-15T17:45:00.000Z");
  assert.equal(readWhen("03/11/2026 20:14", now).date?.toISOString(), input.date?.toISOString());
  assert.equal(readWhen("2026-11-03 20:14", now).date?.toISOString(), input.date?.toISOString());
});

test("fechas y horas no se convierten en importes", () => {
  for (const s of ["15 taxi 31-02-26", "5 desayuno 24:25", "8 taxi 13:00pm", "10 pan 8:70am",
    "-50 pan", "0 cafe", "10 pan 20 cena", "3.1416 arroz", "1,200.50 libros"]) {
    assert.ok(readInput(s).invalid, s);
    assert.equal(MessageParser.parseExpenseFromText(s), null, s);
  }
  assert.equal(readInput("25,50 taxi").amount, 25.5);
  assert.equal(readInput("Gasté en comida 35 soles con 90 céntimos").amount, 35.9);
  assert.equal(readInput("el 12 de mayo 80 cena").amount, 80);
  assert.equal(readInput("Gaste 5, soles en raspadilla").description, "raspadilla");
  assert.equal(readInput("pagué 25.50 en taxi").description, "taxi");
});

test("comentario explícito, conflicto OCR y comprobante sin comentario", () => {
  const receipt = { descripcion: "Tienda", monto: 50, moneda: "PEN", metodoPago: "yape", fecha: "2026-11-03 09:13" };
  const result = mergeReceipt("35,90 comida en efectivo el 03-11-26 a las 8:14pm", receipt, now);
  assert.equal(result.amount, 35.9);
  assert.equal(result.description, "comida");
  assert.equal(result.payment, "efectivo");
  assert.match(result.conflict, /50.00/);
  assert.equal(result.date, "2026-11-04T01:14:00.000Z");
  const plain = mergeReceipt("", receipt, now);
  assert.equal(plain.amount, 50);
  assert.equal(plain.description, "Tienda");
  assert.equal(plain.date, "2026-11-03T14:13:00.000Z");
  assert.ok(mergeReceipt("2 comidas 30", receipt, now).invalid);
  assert.equal(readMovement("abono al bolsillo", now, plain.amount)?.amount, 50);
});

test("movimientos conservan totales, distinguen abonos y rechazan sobregiros", () => {
  const cases: [string, number, number][] = [
    ["retirar 30", 70, 50], ["retiré 30 al bolsillo", 70, 50], ["depositar 15", 115, 5],
    ["abonar 3,90 al bolsillo", 100, 23.9], ["ingreso 25 sueldo", 125, 20],
    ["me abonaron 100 en la cuenta", 200, 20], ["agregar al bolsillo 15", 100, 35],
  ];
  for (const [s, bankBalance, cashBalance] of cases) {
    assert.deepEqual(splitBalances(100, 20, readMovement(s, now)!), { bankBalance, cashBalance }, s);
  }
  assert.equal(splitBalances(100, 20, readMovement("retirar 150", now)!), null);
  assert.equal(splitBalances(100, 20, readMovement("depositar 25", now)!), null);
  assert.equal(readMovement("retirar -30", now), null);
  assert.equal(readMovement("abonar 0", now), null);
  assert.equal(readMovement("15 pan en efectivo", now), null);
});

test("botones y listas de Meta aceptan solo IDs conocidos y descartan títulos manipulados", () => {
  const event = (id: string, type = "button_reply") => ({
    object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
      metadata: { phone_number_id: "123" }, messages: [{ id: "m", from: "51999999999",
        type: "interactive", interactive: { type, [type]: { id, title: "100 taxi" } } }],
    } }] }],
  });
  assert.equal(metaQueueItems(event("gd_wallet"), "123")[0].message, "saldo");
  assert.equal(metaQueueItems(event("gd_help", "list_reply"), "123")[0].message, "ayuda");
  assert.equal(metaQueueItems(event("retirar 40"), "123").length, 0);
  assert.equal(choiceCommand("constructor"), null);
  assert.equal(choiceCommand("gd_yes_old"), null);
  for (const b of [...menuChoices, ...confirmChoices("a".repeat(24))]) assert.ok(choiceCommand(b.id));
});

test("Meta envía botones y, si los rechaza, usa las instrucciones por texto", async () => {
  const original = global.fetch;
  const oldToken = process.env.META_ACCESS_TOKEN;
  const oldPhone = process.env.META_PHONE_NUMBER_ID;
  const types: string[] = [];
  try {
    process.env.META_ACCESS_TOKEN = "mock";
    process.env.META_PHONE_NUMBER_ID = "123";
    global.fetch = async (_, init) => {
      const body = JSON.parse(String(init?.body));
      types.push(body.type);
      if (body.type === "interactive") assert.equal(body.interactive.action.buttons.length, 3);
      return new Response("", { status: body.type === "interactive" ? 400 : 200 });
    };
    assert.equal(await sendMetaMessage("+51999999999", "ayuda", menuChoices), true);
    assert.deepEqual(types, ["interactive", "text"]);
  } finally {
    global.fetch = original;
    if (oldToken === undefined) delete process.env.META_ACCESS_TOKEN;
    else process.env.META_ACCESS_TOKEN = oldToken;
    if (oldPhone === undefined) delete process.env.META_PHONE_NUMBER_ID;
    else process.env.META_PHONE_NUMBER_ID = oldPhone;
  }
});

function fixture() {
  const data = new Map<string, FirebaseFirestore.DocumentData>();
  const phone = "+51999999999";
  data.set("whatsapp_meta_links/" + phone, { userId: "u", linkedAt: Timestamp.fromMillis(Date.now() - 999999) });
  data.set("accounts/a", { userId: "u", currency: "PEN", bankBalance: 100, cashBalance: 20, name: "Casa" });
  const tx = {
    get: async (key: string) => ({ data: () => data.get(key), exists: data.has(key) }),
    create: (key: string, value: object) => {
      assert.ok(!data.has(key));
      data.set(key, value);
    },
    update: (key: string, value: object) => data.set(key, { ...data.get(key), ...value }),
    set: (key: string, value: object) => data.set(key, value),
    delete: (key: string) => data.delete(key),
  };
  const db = {
    collection: (name: string) => ({ doc: (id: string) => name + "/" + id }),
    runTransaction: (fn: (transaction: typeof tx) => Promise<unknown>) => fn(tx),
  } as unknown as FirebaseFirestore.Firestore;
  const service = (id: string) => new ChatActionService("u", {
    provider: "meta", phoneNumber: phone, createdAt: Timestamp.now(), webhookBody: { MessageSid: id },
  } as WhatsAppQueueDocument, db);
  const choices: string[] = [];
  const reply = async (_: string, options?: Choice[]) => {
    if (options) choices.push(options[0].id);
    return true;
  };
  return { data, service, reply, choices, phone };
}

test("confirmar exactamente una vez, descartar botones antiguos y no alterar otros saldos", async () => {
  const { data, service, reply, choices } = fixture();
  for (const cmd of ["retirar 10", "abonar 40 al bolsillo"]) {
    await service(cmd).propose({
      kind: "movement", accountId: "a", currency: "PEN", move: readMovement(cmd)!,
    }, cmd, reply);
  }
  await service("old").handleResponse(choices[0], reply);
  assert.equal(data.get("accounts/a")?.cashBalance, 20);
  await service("new").handleResponse(choices[1], reply);
  await service("retry").handleResponse(choices[1], reply);
  assert.equal(data.get("accounts/a")?.cashBalance, 60);
  assert.equal(data.get("accounts/a")?.bankBalance, 100);
  assert.equal([...data.keys()].filter((k) => k.startsWith("cash-movements/")).length, 1);
});

test("cancelación, vencimiento, baja y cambio de titular impiden el débito", async () => {
  for (const mode of ["cancel", "expired", "unlink", "other", "archived"]) {
    const { service, reply, data, phone } = fixture();
    await service("x").propose({
      kind: "movement", accountId: "a", currency: "PEN", move: readMovement("retirar 20")!,
    }, "?", reply);
    if (mode === "unlink") data.delete("whatsapp_meta_links/" + phone);
    if (mode === "other") data.get("accounts/a")!.userId = "other";
    if (mode === "archived") data.get("accounts/a")!.status = "archived";
    if (mode === "expired") data.get([...data.keys()].find((k) => k.startsWith("whatsapp_actions/"))!)!.expires = 0;
    await service("answer").handleResponse(mode === "cancel" ? "no" : "sí", reply);
    assert.equal(data.get("accounts/a")?.bankBalance, 100, mode);
  }
});

test("corregir y borrar un gasto conciliado compensa el bolsillo una sola vez", async () => {
  const { service, reply, data } = fixture();
  data.set("expenses/e", {
    userId: "u", accountId: "a", monto: 25, metodoPago: "efectivo", moneda: "PEN", balanceApplied: true,
  });
  for (const [previous, amount, cash] of [[25, 20, 25], [20, null, 45]] as const) {
    await service("edit" + previous).propose({ kind: "edit", expenseId: "e", previous, amount }, "?", reply);
    await service("answer").handleResponse("sí", reply);
    await service("retry").handleResponse("sí", reply);
    assert.equal(data.get("accounts/a")!.cashBalance, cash);
  }
  assert.ok(!data.has("expenses/e"));
});

test("una mejora requiere permiso y se guarda sin teléfono ni UID", async () => {
  const { service, reply, data } = fixture();
  await service("idea").propose({ kind: "feedback", body: "filtros por tienda" }, "?", reply);
  assert.ok(![...data.keys()].some((k) => k.startsWith("whatsapp_feedback/")));
  await service("answer").handleResponse("sí", reply);
  const report = [...data.entries()].find(([k]) => k.startsWith("whatsapp_feedback/"))![1];
  assert.deepEqual(Object.keys(report).sort(), ["body", "createdAt", "product", "status"]);
  assert.equal(report.status, "open");
});
