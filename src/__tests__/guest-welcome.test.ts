import { test } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import { guestTopicFor, recentGuestRequest, sendGuestReply } from "../services/guest-welcome";
import { choiceCommand, Choice } from "../utils/bot-buttons";
import { metaQueueItems } from "../utils/meta-webhook";
import { WhatsAppQueueDocument } from "../types";

const guest = (): WhatsAppQueueDocument => ({
  provider: "meta", guestTopic: "welcome", inboundMs: Date.now(), phoneNumber: "+51999999999",
  message: "", webhookBody: { Body: "", From: "", MessageSid: "demo" },
  createdAt: Timestamp.now(), status: "pending", retryCount: 0,
});

test("reconoce saludos completos y rechaza operaciones y datos privados", () => {
  for (const text of ["¡Hola!", "hola 👋🏽", "HOLA", "Inicio", "/inicio", "Menú", "ayuda", "hola Gepres Design"]) {
    assert.equal(guestTopicFor(text), "welcome", text);
  }
  for (const text of ["saldo", "hola 50 taxi", "hola mi cuenta", "abonar 100", "vincular 123", "foto", "pro 50"]) {
    assert.equal(guestTopicFor(text), undefined, text);
  }
  assert.equal(guestTopicFor("CONECTAR"), "connect");
  assert.equal(guestTopicFor("PRO"), "pro");
});

test("solo las preguntas de vinculación sin código pasan al menú", () => {
  const messages = ["Vincular WhatsApp", "vincular", "vincular 123", "vincular abc", "hola " + "ab".repeat(16)]
    .map((body, i) => ({ id: String(i), from: "51999999999", type: "text", text: { body } }));
  const items = metaQueueItems({ object: "whatsapp_business_account", entry: [{ changes: [
    { field: "messages", value: { metadata: { phone_number_id: "123" }, messages } },
  ] }] }, "123");
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((item) => guestTopicFor(item.message)), ["connect", "connect"]);
});

test("el menú permite conectar o consultar PRO con botones y texto, sin asumir el plan", async () => {
  const responses: Array<{text: string, choices: Choice[]}> = [];
  const reply = async (text: string, choices: Choice[] = []) => {
    responses.push({ text, choices });
    return true;
  };
  const data = guest();
  const unlinked = async () => false;
  assert.equal(await sendGuestReply(data, unlinked, reply), "accepted");
  const menu = responses[0];
  assert.match(menu.text, /Gepres Design[\s\S]*Gastos PRO[\s\S]*conectar[\s\S]*PRO/);
  assert.deepEqual(menu.choices.map((c) => c.title), ["Vincular WhatsApp", "Conocer PRO"]);
  for (const choice of menu.choices) {
    const command = choiceCommand(choice.id);
    assert.ok(command);
    const guestTopic = guestTopicFor(command);
    assert.equal(guestTopic, guestTopicFor(choice.title));
    assert.equal(await sendGuestReply({ ...data, guestTopic }, unlinked, reply), "accepted");
  }
  assert.match(responses[1].text, /\/configuracion\?tab=whatsapp[\s\S]*Vincular WhatsApp[\s\S]*10 minutos/);
  assert.match(responses[2].text,
    /\/registro[\s\S]*Solicitar cuenta PRO[\s\S]*revisión[\s\S]*\/configuracion\?tab=perfil/);
  for (const { text, choices } of responses) {
    assert.ok(!text.includes(data.phoneNumber) && text.length <= 1024);
    assert.ok(choices.every((choice) => choice.title.length <= 20));
  }
});

test("los enlaces para visitantes usan el dominio público y respetan la configuración local", async () => {
  const original = process.env.WEBAPP_URL;
  try {
    for (const [url, origin] of [
      ["", "https://gastos.genaropretill.com"],
      ["http://localhost:5173/cuentas", "http://localhost:5173"],
    ]) {
      process.env.WEBAPP_URL = url;
      const links: string[] = [];
      for (const guestTopic of ["connect", "pro"] as const) {
        await sendGuestReply({ ...guest(), guestTopic }, async () => false, async (text) => {
          links.push(...(text.match(/https?:\/\/\S+/g) ?? []));
          return true;
        });
      }
      assert.deepEqual(links, [
        `${origin}/configuracion?tab=whatsapp`,
        `${origin}/registro`,
        `${origin}/configuracion?tab=perfil`,
      ]);
    }
  } finally {
    if (original === undefined) delete process.env.WEBAPP_URL;
    else process.env.WEBAPP_URL = original;
  }
});

test("rechaza respuestas caducadas o tras volver a vincular y permite reintentar un envío fallido", async () => {
  const data = guest();
  assert.equal(recentGuestRequest(undefined), false);
  assert.equal(recentGuestRequest(Date.now() + 60000), false);
  const stale = Date.now() - 15 * 60 * 1000;
  const unexpected = async () => assert.fail("No debe enviarse nada");
  assert.equal(await sendGuestReply(data, async () => true, unexpected), "skipped");
  for (const change of [{ inboundMs: stale }, { metaUserId: "uid" }, { linkHash: "hash" }, { farewellUntilMs: 1 }]) {
    assert.equal(await sendGuestReply({ ...data, ...change }, unexpected, unexpected), "skipped");
  }
  assert.equal(await sendGuestReply(data, async () => false, async () => false), "rejected");
});
