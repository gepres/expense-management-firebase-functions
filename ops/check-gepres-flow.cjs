// Ejecutar después de npm run build. Requiere un emulador local y usa un proyecto demo aislado.
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
if (!/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) {
  throw new Error("Esta prueba solo admite Firestore emulado en 127.0.0.1");
}
const projectId = "demo-gepres-flow";
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
delete process.env.BACKEND_BASE_URL;
delete process.env.CRON_SECRET;
Object.assign(process.env, {
  GCLOUD_PROJECT: projectId, GOOGLE_CLOUD_PROJECT: projectId, FIREBASE_CONFIG: JSON.stringify({ projectId }),
  WHATSAPP_PROVIDER: "meta", META_ACCESS_TOKEN: "mock", META_PHONE_NUMBER_ID: "123",
  ANTHROPIC_API_KEY: "mock", OPENAI_API_KEY: "mock",
});
const { processWhatsAppQueue } = require("../lib/index");
const { metaQueueItems } = require("../lib/utils/meta-webhook");
const { enqueueMetaItem } = require("../lib/services/meta-link.service");
const { AnthropicService } = require("../lib/services/anthropic.service");
const { TranscriptionService } = require("../lib/services/transcription.service");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { createHash } = require("node:crypto");
const db = getFirestore();
const uid = randomUUID();
const phone = "+51999999999";
const sent = [];
const text = () => sent.at(-1)?.interactive?.body?.text || sent.at(-1)?.text?.body;
const choose = (i) => ({ type: "interactive", interactive: {
  type: "button_reply", button_reply: sent.at(-1).interactive.action.buttons[i].reply,
} });
const image = (caption) => ({ type: "image", image: { id: "987", mime_type: "image/jpeg", caption } });
const audio = { type: "audio", audio: { id: "986", mime_type: "audio/ogg" } };
global.fetch = async (url, opts) => {
  if (String(url).endsWith("/123/messages")) {
    sent.push(JSON.parse(opts.body));
    return new Response("{}");
  }
  if (String(url).includes("graph.facebook.com/v27.0/98")) {
    const mime = String(url).includes("/986?") ? "audio/ogg" : "image/jpeg";
    return Response.json({ mime_type: mime, url: "https://lookaside.fbsbx.com/sample", file_size: 5 });
  }
  if (String(url) === "https://lookaside.fbsbx.com/sample") return new Response("media");
  throw new Error("No se permite acceso externo durante la prueba");
};
AnthropicService.prototype.extractReceiptData = async () => ({
  descripcion: "tienda", monto: 25, categoria: "comida", moneda: "PEN", metodoPago: "yape",
  fecha: "2026-11-03 09:30", comercio: "tienda",
});
AnthropicService.prototype.classifyAgainstTaxonomy = async () => "comida";
AnthropicService.prototype.parseExpenseMessage = async () => ({ success: false });
TranscriptionService.prototype.transcribeAudio = async () => "Gasté 13,75 en comida con Yape.";
async function receive(input) {
  const msg = typeof input === "string" ? { type: "text", text: { body: input } } : input;
  const id = randomUUID();
  const [item] = metaQueueItems({ object: "whatsapp_business_account", entry: [{ changes: [
    { field: "messages", value: { metadata: { phone_number_id: "123" }, messages: [{
      timestamp: String(Math.floor(Date.now() / 1000)), ...msg, id, from: phone.slice(1),
    }] } },
  ] }] }, "123");
  await enqueueMetaItem(db, item);
  const ref = db.collection("whatsapp_queue").doc("meta_" + createHash("sha256").update(id).digest("hex"));
  return { ref, snap: await ref.get(), item };
}

async function message(input) {
  const { ref, snap, item } = await receive(input);
  assert.ok(snap.exists, "Se esperaba un evento en cola");
  const count = sent.length;
  await processWhatsAppQueue.run({ data: snap, params: { queueId: ref.id } });
  const result = (await ref.get()).data();
  assert.equal(result.status, "completed", result.error);
  assert.ok(sent.length > count, "Faltó respuesta");
  if (snap.data().guestTopic) {
    assert.equal(result.guestStatus, "accepted");
    assert.equal(result.metaUserId, undefined);
    assert.equal(JSON.stringify(result).includes(phone.slice(1)), false);
    assert.equal(result.message, "");
    assert.equal(result.webhookBody.Body, "");
    await assert.rejects(enqueueMetaItem(db, item), { code: 6 });
    await processWhatsAppQueue.run({ data: snap, params: { queueId: ref.id } });
    assert.equal(sent.length, count + 1);
  }
  return text();
}

async function run() {
  const user = db.collection("users").doc(uid);
  const account = db.collection("accounts").doc();
  const second = db.collection("accounts").doc();
  const expenses = () => db.collection("expenses").where("userId", "==", uid).get();
  const balances = async () => {
    const data = (await second.get()).data();
    return [data.bankBalance, data.cashBalance];
  };
  assert.match(await message("¡Hola! 👋"), /Gepres Design.*Gastos PRO/s);
  const oldProButton = choose(1);
  assert.match(await message(oldProButton), /Solicitar cuenta PRO.*tab=perfil/s);
  assert.match(await message(choose(0)), /tab=whatsapp.*Vincular WhatsApp/s);
  for (const input of ["saldo", "50 taxi", "hola 30 soles", audio, image("hola"),
    { type: "text", timestamp: "1", text: { body: "inicio" } }]) {
    assert.equal((await receive(input)).snap.exists, false);
  }
  assert.equal((await db.collection("users").get()).size, 0);
  assert.equal((await db.collection("whatsapp_meta_links").get()).size, 0);
  const delayed = await receive("inicio");
  assert.equal(delayed.snap.data().guestTopic, "welcome");
  await user.set({ role: "pro", name: "Ana" });
  const methods = user.collection("paymentMethods");
  for (const [id, nombre] of Object.entries({
    efectivo: "Efectivo", yape: "Yape", plin: "Plin", transferencia: "Transferencia",
    tarjeta_credito: "Tarjeta de Crédito", tarjeta_debito: "Tarjeta de Débito",
  })) await methods.doc(id).set({ nombre });
  const code = randomUUID().replaceAll("-", "");
  await db.collection("whatsapp_link_requests").doc(uid).set({
    phoneNumber: phone, codeHash: createHash("sha256").update(code).digest("hex"),
    expiresAt: Timestamp.fromMillis(Date.now() + 600000),
  });
  assert.match(await message("vincular " + code), /Gepres Design.*vinculado/s);
  const afterLink = sent.length;
  await processWhatsAppQueue.run({ data: delayed.snap, params: { queueId: delayed.ref.id } });
  const skipped = (await delayed.ref.get()).data();
  assert.equal(skipped.guestStatus, "skipped");
  assert.equal(skipped.phoneNumber, undefined);
  assert.equal(sent.length, afterLink);
  assert.match(await message(oldProButton), /Estás en \*Gastos\*/);
  assert.match(await message(choose(2)), /ayuda movimientos/);
  assert.match(await message("saldo"), /Crea tu cuenta/);
  const base = { userId: uid, currency: "PEN", bankBalance: 100, cashBalance: 20, status: "active" };
  await account.set({ ...base, name: "Casa", isDefault: true });
  await second.set({ ...base, name: "Negocio", isDefault: false });
  await user.collection("categories").doc("comida").set({ nombre: "comida" });
  assert.match(await message("usar cuenta negocio"), /Negocio/);
  assert.match(await message("saldo"), /Negocio.*Bolsillo.*20\.00/s);
  assert.match(await message(choose(1)), /método habitual/);
  assert.match(await message(choose(1)), /Yape/);
  assert.match(await message("gaste en comida 35.90 el 03-11-26 a las 8:14pm"), /35\.90.*Yape.*03\/11\/2026 20:14/s);
  let exp = (await expenses()).docs[0].data();
  assert.equal(exp.accountId, second.id);
  assert.equal(exp.monto, 35.9);
  assert.equal(exp.fecha.toDate().toISOString(), "2026-11-04T01:14:00.000Z");
  assert.equal(exp.balanceApplied, false);
  assert.match(await message("5 comida del bolsillo"), /Efectivo/);
  assert.match(await message("retirar 40"), /banco → bolsillo/);
  const confirm = choose(0);
  await message(confirm);
  await message(confirm);
  assert.deepEqual(await balances(), [60, 60]);
  await message("depositar 10");
  await message("sí");
  assert.deepEqual(await balances(), [70, 50]);
  await message("abonar 5 al bolsillo");
  await message("no");
  assert.deepEqual(await balances(), [70, 50]);
  await message(image("abono al bolsillo"));
  await message(choose(0));
  assert.deepEqual(await balances(), [70, 75]);
  await message("ingreso 100 sueldo");
  await message("sí");
  assert.deepEqual(await balances(), [170, 75]);
  assert.equal((await expenses()).size, 2);
  assert.match(await message(image("comida 35,90 en efectivo el 03-11-26 a las 8:14pm")), /35\.90.*20:14.*Efectivo.*25\.00/s);
  assert.equal((await expenses()).size, 2);
  assert.match(await message(choose(0)), /Guardé/);
  assert.equal((await expenses()).size, 3);
  await message("pago habitual efectivo");
  assert.match(await message(audio), /13\.75.*Pago · Yape \(banco\)/s);
  await message("sí");
  assert.equal((await expenses()).size, 4);
  assert.match(await message("resumen noviembre"), /71.80/);
  assert.match(await message("mejora filtrar recibos por tienda"), /Compartir/);
  assert.match(await message(choose(0)), /sugerencia con el código/);
  assert.match(await message("cuenta principal"), /Casa/);
  assert.match(await message("saldo"), /Casa.*Banco.*100\.00/s);
  assert.equal((await db.collection("cash-movements").where("userId", "==", uid).get()).size, 4);
  // El catálogo pertenece al usuario. No usar el otro nombre de colección ni otro perfil.
  await user.collection("payment_methods").doc("tarjeta").set({ nombre: "Tarjeta" });
  await db.collection("users").doc("otra").collection("paymentMethods").doc("tarjeta").set({ nombre: "Tarjeta" });
  const methodOf = async (amount) => (await expenses()).docs.find(d => d.data().monto === amount)?.data().metodoPago;
  assert.match(await message("12.11 comida con tarjeta"), /Con qué pagaste.*Tarjeta de Crédito.*Tarjeta de Débito/s);
  const oldChoice = choose(0);
  assert.match(await message("sí"), /Con qué pagaste/);
  assert.equal(await methodOf(12.11), undefined);
  assert.match(await message(choose(1)), /Guardar este gasto.*Tarjeta de Débito/s);
  assert.equal(await methodOf(12.11), undefined);
  const confirmDebit = choose(0);
  await message(confirmDebit);
  await message(confirmDebit);
  assert.equal(await methodOf(12.11), "tarjeta_debito");
  assert.equal((await expenses()).size, 5);
  assert.match(await message("12.12 comida con tarjeta"), /Con qué pagaste/);
  assert.match(await message(oldChoice), /no está disponible/);
  assert.match(await message("crédito"), /Tarjeta de Crédito/);
  await methods.doc("tarjeta_credito").delete();
  assert.match(await message("sí"), /No guardé/);
  assert.equal(await methodOf(12.12), undefined);
  assert.match(await message("12.13 comida con tarjeta"), /Tarjeta de Débito/);
  assert.equal(await methodOf(12.13), "tarjeta_debito");
  await methods.doc("visa-propia").set({ nombre: "Tarjeta de Crédito" });
  await account.update({ type: "bank", cardType: "credit" });
  assert.match(await message("12.14 comida con tarjeta"), /Tarjeta de Crédito/);
  assert.equal(await methodOf(12.14), "visa-propia");
  assert.match(await message("12.15 comida con tarjeta de débito"), /difiere del tipo/);
  await message("no");
  assert.equal(await methodOf(12.15), undefined);
  await account.update({ cardType: null });
  assert.match(await message(image("comida con tarjeta")), /Con qué pagaste/);
  await message("cancelar");
  assert.equal((await expenses()).size, 7);
  assert.match(await message("12.16 comida con tarjeta"), /Con qué pagaste/);
  await message("1");
  await account.update({ cardType: "debit" });
  assert.match(await message("sí"), /cambió/);
  assert.equal(await methodOf(12.16), undefined);
  assert.match(await message("12.17 comida con tarjeta"), /Tarjeta de Débito/);
  assert.equal(await methodOf(12.17), "tarjeta_debito");
  assert.deepEqual(await balances(), [170, 75]);
  console.log("OK · métodos del usuario, crédito y débito, elección, imagen, cambios de catálogo y duplicados");
  const snapshot = await balances();
  await db.collection("whatsapp_meta_links").doc(phone).delete();
  await user.update({ whatsappMetaPhone: null, whatsappMetaLinkedAt: null });
  assert.match(await message("inicio"), /Gepres Design.*Gastos PRO/s);
  assert.match(await message(choose(0)), /tab=whatsapp/);
  assert.match(await message("hola"), /Gepres Design.*Gastos PRO/s);
  assert.match(await message("PRO"), /Solicitar cuenta PRO/);
  assert.equal((await receive("saldo")).snap.exists, false);
  assert.deepEqual(await balances(), snapshot);
  assert.equal((await expenses()).size, 8);
  assert.equal((await user.get()).data().whatsappMetaPhone, null);
  for (const withReplacement of [true, false]) {
    const nextCode = randomUUID().replaceAll("-", "");
    const request = db.collection("whatsapp_link_requests").doc(uid);
    await request.set({
      phoneNumber: phone, codeHash: createHash("sha256").update(nextCode).digest("hex"),
      expiresAt: Timestamp.fromMillis(Date.now() + 600000),
    });
    const intro = "¡Hola, Gepres Design! Quiero conectar mi WhatsApp a Gastos para registrar mis movimientos.";
    const body = (withReplacement ? "� " + intro + " �\n\n� " : intro + "\n\n") + "Código de vinculación: " + nextCode;
    assert.match(await message(body), /Gepres Design.*vinculado/s);
    assert.equal((await user.get()).data().whatsappMetaPhone, phone);
    assert.equal((await request.get()).exists, false);
    assert.equal((await receive(body)).snap.exists, false);
    assert.match(await message("inicio"), /Estás en \*Gastos\*/);
    assert.deepEqual(await balances(), snapshot);
    await db.collection("whatsapp_meta_links").doc(phone).delete();
    await user.update({ whatsappMetaPhone: null, whatsappMetaLinkedAt: null });
  }
  console.log("OK · revinculación con U+FFFD y texto limpio, perfil confirmado y código de un solo uso");
  console.log("OK · menú público antes y después de desvincular, botones, duplicados, privacidad y revinculación");
  console.log("OK · alta, menú, cuenta, preferencias, fecha, efectivo, retiro, duplicados, depósito, abonos, imagen, voz, consulta y sugerencia");
}

run().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => db.terminate());
