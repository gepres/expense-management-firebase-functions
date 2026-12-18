import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { metaChallenge, metaQueueId, metaQueueItems, validMetaSignature } from "../utils/meta-webhook";
import { confirmMetaLink, enqueueMetaItem, verifiedMetaUser } from "../services/meta-link.service";
import { downloadMetaMedia, sendMetaMessage } from "../services/meta.service";
import { MessageParser } from "../utils/message-parser";

const phone = "+51999999999";
const msg = { id: "wamid.123/ABC=", from: phone.slice(1), type: "text", text: { body: "50 almuerzo" } };
const event = (messages: Array<Partial<typeof msg> & Record<string, unknown>>, field = "messages") => ({
  object: "whatsapp_business_account",
  entry: [{ changes: [{ field, value: { metadata: { phone_number_id: "123" }, messages } }] }],
});

test("GET devuelve el desafío exacto únicamente con modo y token válidos", () => {
  const query = { "hub.mode": "subscribe", "hub.verify_token": "clave", "hub.challenge": "00034" };
  assert.equal(metaChallenge(query, "clave"), "00034");
  assert.equal(metaChallenge(query, "otro"), null);
  assert.equal(metaChallenge({ ...query, "hub.mode": "unsubscribe" }, "clave"), null);
});

test("la firma cubre el cuerpo original y falla si cambia un byte", () => {
  const raw = Buffer.from(JSON.stringify(event([msg])));
  const signature = "sha256=" + createHmac("sha256", "secret").update(raw).digest("hex");
  assert.equal(validMetaSignature(raw, signature, "secret"), true);
  assert.equal(validMetaSignature(Buffer.concat([raw, Buffer.from(" ")]), signature, "secret"), false);
  assert.equal(validMetaSignature(raw, signature, "otro"), false);
  assert.equal(validMetaSignature(raw, undefined, "secret"), false);
  assert.equal(validMetaSignature(raw, "sha256=x", "secret"), false);
});

test("mapea mensajes, comprobantes y notas de voz sin mezclar líneas ni ecos", () => {
  const input = event([
    msg,
    { ...msg, id: "2", type: "image", image: { id: "700", caption: "taxi", mime_type: "image/jpeg" } },
    { ...msg, id: "3", type: "audio", audio: { id: "701", mime_type: "audio/ogg; codecs=opus" } },
    { ...msg, id: "4", type: "document" },
    { ...msg, from: "invalido" },
    { ...msg, type: "image", image: { id: "abc", mime_type: "image/jpeg" } },
  ]);
  const items = metaQueueItems(input, "123");
  assert.equal(items.length, 3);
  assert.equal(items[0].phoneNumber, phone);
  assert.equal(items[0].message, "50 almuerzo");
  assert.equal(items[0].webhookBody.MessageSid, msg.id);
  assert.equal(items[0].provider, "meta");
  assert.equal(items[1].message, "taxi");
  assert.equal(items[1].webhookBody.MetaMediaId, "700");
  assert.equal(MessageParser.hasMedia(items[1].webhookBody), true);
  assert.equal(items[2].webhookBody.MediaContentType0, "audio/ogg");
  assert.equal(metaQueueItems(input, "999").length, 0);
  assert.equal(metaQueueItems(event([msg], "smb_message_echoes"), "123").length, 0);
  assert.equal(metaQueueItems(event([msg], "history"), "123").length, 0);
  const receipt = { metadata: { phone_number_id: "123" }, statuses: [{ id: msg.id }] };
  const change = { field: "messages", value: receipt };
  assert.deepEqual(metaQueueItems({ ...input, entry: [{ changes: [change] }] }, "123"), []);
});

test("ignora números sin vincular y los reintentos usan un solo documento sin sobrescribirlo", async () => {
  const [item] = metaQueueItems(event([msg]), "123");
  const queue = new Map<string, {metaUserId: string}>();
  let owner: string | undefined;
  const db = {
    runTransaction: (fn: (tx: unknown) => Promise<void>) => fn({
      get: (ref: {get: () => unknown}) => ref.get(),
      create: (ref: {create: (data: unknown) => void}, data: unknown) => ref.create(data),
    }),
    collection: (name: string) => ({
      doc: (id: string) => ({
        get: async () => ({ data: () => ({ userId: owner }) }),
        create: (data: {metaUserId: string}) => {
          assert.equal(name, "whatsapp_queue");
          if (queue.has(id)) throw Object.assign(new Error("duplicate"), { code: 6 });
          queue.set(id, data);
        },
      }),
    }),
  } as unknown as FirebaseFirestore.Firestore;
  await enqueueMetaItem(db, item);
  assert.equal(queue.size, 0);
  owner = "uid1";
  await enqueueMetaItem(db, item);
  await assert.rejects(enqueueMetaItem(db, item), { code: 6 });
  assert.equal(queue.size, 1);
  assert.match(metaQueueId(msg.id), /^meta_[a-f0-9]{64}$/);
  assert.equal(queue.get(metaQueueId(msg.id))?.metaUserId, "uid1");
  owner = "uid2";
  assert.equal(await verifiedMetaUser(db, phone, "uid1"), null);
});

test("el código no se guarda en claro y solo se consume una vez desde su teléfono, antes del vencimiento", async () => {
  const code = "ab".repeat(16);
  const [item] = metaQueueItems(event([{ ...msg, text: { body: "vincular " + code } }]), "123");
  const hash = createHash("sha256").update(code).digest("hex");
  assert.equal(item.linkHash, hash);
  assert.equal(JSON.stringify(item).includes(code), false);
  assert.equal(metaQueueItems(event([{ ...msg, text: { body: "vincular 123" } }]), "123").length, 0);
  let expiresAt = Timestamp.fromMillis(Date.now() - 1);
  let consumed = false;
  let owner: string | undefined;
  const owners: string[] = [];
  const request = { id: "uid1", ref: "request", data: () => ({ phoneNumber: phone, expiresAt }) };
  const tx = {
    get: async (ref: string) => {
      if (ref === hash) return { docs: consumed ? [] : [request] };
      if (ref === "users/uid1") return { exists: true };
      return { exists: !!owner };
    },
    create: (path: string, data: {userId: string, metaUserId: string}) => {
      if (path.startsWith("whatsapp_queue/")) {
        owners.push(data.metaUserId);
        return;
      }
      assert.equal(path, "whatsapp_meta_links/" + phone);
      owner = data.userId;
    },
    update: (path: string, data: {whatsappMetaPhone: string}) => {
      assert.equal(path, "users/uid1");
      assert.equal(data.whatsappMetaPhone, phone);
    },
    delete: () => {
      consumed = true;
    },
  };
  const db = {
    collection: (name: string) => ({
      doc: (id: string) => name + "/" + id,
      where: (_field: string, _op: string, value: string) => ({ limit: () => value }),
    }),
    runTransaction: (fn: (t: typeof tx) => Promise<boolean>) => fn(tx),
  } as unknown as FirebaseFirestore.Firestore;
  assert.equal(await confirmMetaLink(db, phone, hash), false);
  await enqueueMetaItem(db, item);
  expiresAt = Timestamp.fromMillis(Date.now() + 60000);
  await enqueueMetaItem(db, { ...item, phoneNumber: "+51999999998" });
  assert.deepEqual(owners, []);
  await enqueueMetaItem(db, item);
  assert.deepEqual(owners, ["uid1"]);
  assert.equal(consumed, false);
  assert.equal(await confirmMetaLink(db, "+51999999998", hash), false);
  assert.equal(consumed, false);
  owner = "otraCuenta";
  assert.equal(await confirmMetaLink(db, phone, hash), false);
  owner = undefined;
  assert.equal(await confirmMetaLink(db, phone, hash), true);
  assert.equal(owner, "uid1");
  await enqueueMetaItem(db, item);
  assert.deepEqual(owners, ["uid1"]);
  assert.equal(await confirmMetaLink(db, phone, hash), false);
});

test("envía por Cloud API y conserva pares Unicode al separar mensajes largos", async (t) => {
  process.env.META_ACCESS_TOKEN = "mock";
  process.env.META_PHONE_NUMBER_ID = "123";
  const bodies: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.match(url, /^https:\/\/graph\.facebook\.com\/v\d+\.0\/123\/messages$/);
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer mock");
    const body = JSON.parse(String(options.body));
    assert.equal(body.to, phone.slice(1));
    assert.equal(body.messaging_product, "whatsapp");
    bodies.push(body.text.body);
    return new Response("{}", { status: 200 });
  });
  const text = "a".repeat(4095) + "🍔";
  assert.equal(await sendMetaMessage(phone, text + " saldo"), true);
  assert.deepEqual(bodies, [text, " saldo"]);
});

test("descarga audio solo tras consultar su ID, rechaza hosts ajenos y ficheros demasiado grandes", async (t) => {
  process.env.META_ACCESS_TOKEN = "mock";
  process.env.META_PHONE_NUMBER_ID = "123";
  let url = "https://lookaside.fbsbx.com/media";
  let size = 3;
  let downloads = 0;
  t.mock.method(globalThis, "fetch", async (path: string | URL, options: RequestInit) => {
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer mock");
    assert.equal(options.redirect, "error");
    if (String(path).endsWith("/701?phone_number_id=123")) {
      return Response.json({ url, mime_type: "audio/ogg; codecs=opus", file_size: size });
    }
    downloads++;
    assert.equal(String(path), url);
    return new Response("ogg");
  });
  assert.deepEqual(await downloadMetaMedia("701"), { base64: "b2dn", mimeType: "audio/ogg" });
  size = 17 * 1024 * 1024;
  assert.equal(await downloadMetaMedia("701"), null);
  size = 3;
  url = "https://example.org/untrusted";
  assert.equal(await downloadMetaMedia("701"), null);
  assert.equal(downloads, 1);
});

test("el saludo de Gastos protege el código y la hora original de Meta", () => {
  const code = "fa".repeat(16);
  const intro = "👋 ¡Hola, Gepres Design! Quiero conectar mi WhatsApp a Gastos para registrar mis movimientos. 💸";
  const timestamp = String(Math.floor(Date.now() / 1000) - 60);
  const text = { body: intro+"\n\n🔐 Código de vinculación: "+code };
  const [item] = metaQueueItems(event([{ ...msg, text, timestamp }]), "123");
  assert.equal(item.linkHash, createHash("sha256").update(code).digest("hex"));
  assert.equal(item.inboundMs, Number(timestamp)*1000);
  assert.equal(JSON.stringify(item).includes(code), false);
  assert.equal(metaQueueItems(event([{ ...msg, text: { body: text.body+" basura" } }]), "123").length, 0);
});
test("vincula desde wa.me con emojis, sin ellos y con caracteres de sustitución", () => {
  const code = "cd".repeat(16);
  const hash = createHash("sha256").update(code).digest("hex");
  const intro = "¡Hola, Gepres Design! Quiero conectar mi WhatsApp a Gastos para registrar mis movimientos.";
  const label = "Código de vinculación: ";
  const parse = (body: string) => metaQueueItems(event([{ ...msg, text: { body } }]), "123");
  for (const body of [
    intro + "\n\n" + label + code,
    "� " + intro + " �\r\n\r\n� " + label + code,
    "👋 " + intro + " ��\n🔐 " + label + code.toUpperCase(),
    "vincular " + code,
  ]) {
    const items = parse(body);
    assert.equal(items.length, 1);
    assert.equal(items[0].linkHash, hash);
    assert.equal(items[0].webhookBody.Body, "vincular");
    assert.ok(!JSON.stringify(items).toLowerCase().includes(code));
  }
  for (const body of [
    intro + " " + label + code + " saldo", "otra cosa " + label + code, code,
    intro + " " + label + code.slice(1), intro + " " + label + code.slice(0, 5) + "�" + code.slice(5),
    intro + " " + label + code + code,
  ]) assert.equal(parse(body).length, 0);
});

test("solo se despide en la ventana de atención y sin una nueva vinculación", async () => {
  const { sendFarewell } = await import("../services/farewell");
  const [item] = metaQueueItems(event([msg]), "123");
  const data = { ...item, createdAt: Timestamp.now(), farewellUntilMs: Date.now()+10000 };
  const messages: string[] = [];
  const send = async (s: string) => {
    messages.push(s); return true;
  };
  assert.equal(await sendFarewell(data, async () => true, send), "skipped");
  assert.equal(await sendFarewell({ ...data, farewellUntilMs: Date.now()-1 }, async () => false, send), "skipped");
  assert.equal(await sendFarewell(data, async () => false, send), "accepted");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Hasta pronto/);
  assert.equal(messages[0].includes(data.phoneNumber), false);
});
