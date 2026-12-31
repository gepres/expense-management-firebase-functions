// Requiere el emulador de Firestore. Sustituye solo Meta y la lectura de imágenes y audios.
import assert from "node:assert/strict";
import { mock } from "node:test";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { Choice, choiceCommand } from "../utils/bot-buttons";
import meta = require("../services/meta.service");
import { AnthropicService } from "../services/anthropic.service";
import { TranscriptionService } from "../services/transcription.service";

async function run() {
  const projectId = "demo-gastos-clasificacion";
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "") ||
      process.env.GCLOUD_PROJECT !== projectId) throw Error("Solo se permite el emulador local de demostración.");
  process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });
  process.env.WHATSAPP_PROVIDER = "meta";
  // Los SDK exigen un valor en el constructor incluso si el método está simulado.
  process.env.ANTHROPIC_API_KEY = "emulator-only";
  process.env.OPENAI_API_KEY = "emulator-only";
  mock.method(globalThis, "fetch", async () => {
    throw Error("La prueba no permite peticiones externas");
  });
  delete process.env.CRON_SECRET;
  delete process.env.BACKEND_BASE_URL;
  const { processWhatsAppQueue } = await import("../index");
  const db = getFirestore();
  const uid = db.collection("users").doc().id;
  const phone = "+51900000001";
  const user = db.doc("users/" + uid);
  const method = { nombre: "Plin", userId: uid };
  const food = { nombre: "Alimentos", userId: uid, subcategorias: [
    { id: "delivery", nombre: "Delivery", suggestions_ideas: ["Rappi"] },
    { id: "calle", nombre: "Comida callejera", suggestions_ideas: ["anticucho", "PFC"] },
  ] };
  await Promise.all([
    user.set({ role: "pro" }),
    db.doc("whatsapp_meta_links/" + phone).set({ userId: uid, linkedAt: Timestamp.fromMillis(Date.now() - 10000) }),
    db.doc("accounts/" + uid).set({ name: "Principal", userId: uid, status: "active", isDefault: true,
      currency: "PEN", bankBalance: 100, cashBalance: 50, type: "bank" }),
    user.collection("paymentMethods").doc("plin").set(method),
    user.collection("categories").doc("alimentacion").set(food),
    user.collection("categories").doc("otros").set({ nombre: "Otros", userId: uid }),
    user.collection("categories").doc("transporte").set({ nombre: "Transporte", userId: uid,
      subcategorias: [{ id: "bus", nombre: "Colectivo" }] }),
  ]);
  const expenses = () => db.collection("expenses").where("userId", "==", uid).get();
  const replies: { text: string; buttons: Choice[] }[] = [];
  mock.method(meta, "sendMetaMessage", async (_to: string, text: string, buttons: Choice[] = []) => {
    replies.push({ text, buttons });
    return true;
  });
  mock.method(meta, "downloadMetaMedia", async (type: string) => ({ mimeType: type, base64: "dGVzdA==" }));
  // Cargo de hace seis días. El emulador usa un reloj real para la caducidad de las confirmaciones.
  const day = new Date(Date.now() - (6 * 24 + 5) * 3600000);
  const isoDay = day.toISOString().slice(0, 10);
  const month = "Ene Feb Mar Abr May Jun Jul Ago Sep Oct Nov Dic".split(" ")[day.getUTCMonth()];
  const dow = "Dom Lun Mar Mié Jue Vie Sáb".split(" ")[day.getUTCDay()];
  const expected = isoDay.split("-").reverse().join("/") + " 21:20 (Perú)";
  let stamp = dow + " " + day.getUTCDate() + " " + month + " | 9:20 pm";
  mock.method(AnthropicService.prototype, "extractReceiptData", async () => ({
    descripcion: "Compra", comercio: "Rappi", monto: 8, moneda: "PEN", fecha: stamp,
    metodoPago: "plin", categoria: "otros", subcategoria: null,
  }));
  mock.method(TranscriptionService.prototype, "transcribeAudio", async () => "Gasté 8 en anticucho, con Plin.");
  const send = async (message: string, type = "") => {
    const ref = db.collection("whatsapp_queue").doc();
    const media = type ? { NumMedia: "1", MediaContentType0: type, MetaMediaId: type } : {};
    await ref.set({
      provider: "meta", phoneNumber: phone, message, metaUserId: uid, createdAt: Timestamp.now(), status: "pending",
      webhookBody: { MessageSid: ref.id, Body: message, ...media },
    });
    const data = await ref.get();
    const before = replies.length;
    const event = { data, params: { queueId: ref.id } };
    await processWhatsAppQueue.run(event as Parameters<typeof processWhatsAppQueue.run>[0]);
    const result = (await ref.get()).data();
    assert.equal(result?.status, "completed", result?.error);
    assert.ok(replies.length > before, "Falta la respuesta");
    const { text, buttons } = replies[replies.length - 1];
    assert.ok(buttons.length <= 3 && (!buttons.length || text.length <= 1024));
    for (const b of buttons) {
      assert.ok(b.title.length <= 20);
      assert.ok(choiceCommand(b.id));
    }
    return { text, button: (title: string) => buttons.find((b) => b.title === title)!.id };
  };
  const photo = await send("Comida callejera, pague con plin", "image/jpeg");
  assert.match(photo.text, /Descripción · Comida callejera\n/);
  assert.match(photo.text, /Categoría · Alimentos\nSubcategoría · Comida callejera/);
  assert.ok(photo.text.includes(expected));
  const old = photo.button("Confirmar");
  const menu = await send(photo.button("Cambiar categoría"));
  const sub = await send(menu.button("Transporte"));
  assert.match((await send("sí")).text, /Elige una subcategoría/);
  const updated = await send(sub.button("Colectivo"));
  assert.match(updated.text, /Categoría · Transporte\nSubcategoría · Colectivo/);
  for (const label of ["Principal", "PEN 8.00", expected, "Plin (banco)", "Rappi"]) {
    assert.ok(updated.text.includes(label));
  }
  assert.match((await send(old)).text, /no está disponible/);
  assert.equal((await expenses()).size, 0);
  const confirm = updated.button("Confirmar");
  const saved = await send(confirm);
  assert.match(saved.text, /Gasto guardado/);
  assert.ok(saved.text.includes(expected));
  await send(confirm);
  const result = await expenses();
  assert.equal(result.size, 1);
  assert.equal(result.docs[0].data().subcategoria, "bus");
  assert.equal(result.docs[0].data().matchedLevel, "user_correction");
  assert.equal(result.docs[0].data().fecha.toMillis(), Date.parse(isoDay + "T21:20:00-05:00"));
  stamp = "31 feb | 9:20 pm";
  const unclear = await send("Comida callejera", "image/jpeg");
  assert.match(unclear.text, /Reenvía la foto con la fecha/);
  assert.equal((await expenses()).size, 1);
  stamp = "";
  const undated = await send("Comida callejera", "image/jpeg");
  assert.match(undated.text, /No vi la fecha en la foto/);
  await send(undated.button("Cancelar"));
  assert.equal((await expenses()).size, 1);
  stamp = "2026-12-17 22:19";
  const second = await send("Transporte, colectivo, pague con plin", "image/jpeg");
  assert.match(second.text, /Descripción · Colectivo\n/);
  assert.match(second.text, /Categoría · Transporte\nSubcategoría · Colectivo/);
  await send("cambiar categoría");
  await send("1");
  const byText = await send("comida callejera");
  assert.match(byText.text, /Subcategoría · Comida callejera/);
  await send(byText.button("Cancelar"));
  const plain = await send("pagué con Plin", "image/jpeg");
  assert.match(plain.text, /Descripción · Compra\n/);
  assert.match(plain.text, /Subcategoría · Delivery/);
  await send("no");
  await user.collection("paymentMethods").doc("credito").set({ ...method, nombre: "Tarjeta de Crédito" });
  await user.collection("paymentMethods").doc("debito").set({ ...method, nombre: "Tarjeta de Débito" });
  const cards = await send("Comida callejera, con tarjeta", "image/jpeg");
  const debit = await send(cards.button("Tarjeta de Débito"));
  assert.match(debit.text, /Pago · Tarjeta de Débito/);
  assert.match(debit.text, /Subcategoría · Comida callejera/);
  await send(debit.button("Cambiar categoría"));
  const noSubs = await send("Otros");
  assert.match(noSubs.text, /Categoría · Otros\nSubcategoría · Sin subcategoría/);
  assert.match(noSubs.text, /Pago · Tarjeta de Débito/);
  assert.match(noSubs.text, /imagen sugiere plin/);
  // Una categoría con más de ocho subcategorías llega completa y se puede elegir la última.
  const names = ["Agua", "Cable", "Gas", "Internet", "Luz", "Mantenimiento", "Streaming", "Teléfono", "Vigilancia"];
  const services = user.collection("categories").doc("servicios");
  await services.set({ nombre: "Servicios", userId: uid,
    subcategorias: names.map((nombre) => ({ id: nombre.toLowerCase(), nombre })) });
  await send("cambiar clasificación");
  const sent = replies.length;
  const all = await send("Servicios");
  assert.equal(replies.length, sent + 1, "La bienvenida no debe acompañar al menú");
  for (const name of [...names, "Sin subcategoría"]) assert.ok(all.text.includes(". " + name), name);
  assert.match((await send("9")).text, /Categoría · Servicios\nSubcategoría · Vigilancia/);
  await services.delete();
  await send("cancelar");
  assert.match((await send("Servicios")).text, /Hola/);
  await send("Comida callejera, con tarjeta", "image/jpeg");
  await send("Tarjeta de Débito");
  await send("cambiar clasificación");
  await send("volver");
  await send("no");
  const conflict = await send("8 PFC Rappi con plin");
  assert.match(conflict.text, /También coincide · Alimentos → Comida callejera/);
  await send(conflict.button("Cancelar"));
  const audio = await send("", "audio/ogg");
  assert.match(audio.text, /Subcategoría · Comida callejera/);
  await user.collection("categories").doc("alimentacion").delete();
  const changed = await send(audio.button("Confirmar"));
  assert.match(changed.text, /Cambió tu catálogo/);
  await send("cancelar");
  assert.equal((await expenses()).size, 1);
  // La promoción vence con un gasto por confirmar. No se guarda ni se leen fotos hasta renovarla.
  stamp = "2026-12-17 22:19";
  await user.collection("categories").doc("alimentacion").set(food);
  const promo = (ms: number) =>
    user.set({ role: "promocional", promoExpiresAt: Timestamp.fromMillis(Date.now() + ms) });
  await promo(60000);
  const pending = await send("Comida callejera, con plin", "image/jpeg");
  await promo(-1000);
  const blocked = [[pending.button("Confirmar")], ["8 taxi"], ["ayuda"], ["", "image/jpeg"], ["", "audio/ogg"]];
  for (const [text, type] of blocked) {
    assert.match((await send(text, type)).text, /ya no está activo/);
  }
  assert.equal((await expenses()).size, 1);
  await promo(60000);
  assert.match((await send(pending.button("Confirmar"))).text, /Gasto guardado/);
  assert.equal((await expenses()).size, 2);
  // Los límites del panel también valen en el bot, con los tokens extra del mes.
  const usage = uid + "_" + new Date().toISOString().slice(0, 7);
  await user.set({ role: "pro" });
  await db.doc("appConfig/aiQuota").set({ standardTokens: 10000, promocionalTokens: 80000, proTokens: 200000 });
  await db.doc("aiUsageMonthly/" + usage).set({ totalTokens: 200000 });
  for (const type of ["image/jpeg", "audio/ogg"]) assert.match((await send("", type)).text, /límite mensual de IA/);
  await db.doc("aiQuotaAdjust/" + usage).set({ bonusTokens: 100000 });
  assert.match((await send("Comida callejera, con plin", "image/jpeg")).text, /Subcategoría · Comida callejera/);
  await send("cancelar");
  console.log("OK · fecha visible y guardada, fecha dudosa, fotos, voz, tarjetas, botones, registro único, " +
    "plan y cuota.");
  await db.terminate();
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
