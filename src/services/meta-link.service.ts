import { Timestamp } from "firebase-admin/firestore";
import { UserData, WhatsAppQueueDocument } from "../types";
import { metaQueueId } from "../utils/meta-webhook";
import { guestTopicFor, recentGuestRequest } from "./guest-welcome";

type Item = Omit<WhatsAppQueueDocument, "createdAt">;

async function validRequest(
  db: FirebaseFirestore.Firestore,
  tx: FirebaseFirestore.Transaction,
  phone: string,
  linkHash: string
) {
  const matches = await tx.get(
    db.collection("whatsapp_link_requests").where("codeHash", "==", linkHash).limit(1)
  );
  const request = matches.docs[0];
  if (!request) return null;
  const { phoneNumber, expiresAt } = request.data();
  return phoneNumber === phone && expiresAt instanceof Timestamp && expiresAt.toMillis() > Date.now() ?
    request : null;
}

// El alta y el mensaje se asocian al usuario en la misma transacción.
// Sin vínculo, solo se admiten las opciones públicas. Jamás se encolan movimientos del visitante.
export async function enqueueMetaItem(db: FirebaseFirestore.Firestore, item: Item) {
  await db.runTransaction(async (tx) => {
    const link = db.collection("whatsapp_meta_links").doc(item.phoneNumber);
    const existing = item.linkHash ? null : (await tx.get(link)).data();
    const metaUserId = item.linkHash ?
      (await validRequest(db, tx, item.phoneNumber, item.linkHash))?.id :
      existing?.userId;
    const id = metaQueueId(item.webhookBody.MessageSid);
    if (!metaUserId) {
      // Nunca reciclar un código inválido, un adjunto o una operación privada como saludo.
      if (existing || item.linkHash || item.webhookBody.MetaMediaId || !recentGuestRequest(item.inboundMs)) return;
      const guestTopic = guestTopicFor(item.message);
      if (!guestTopic) return;
      // Conservar solo el destino temporal y el tema. El ID opaco evita repetir la respuesta.
      tx.create(db.collection("whatsapp_queue").doc(id), {
        provider: "meta", guestTopic, inboundMs: item.inboundMs, phoneNumber: item.phoneNumber,
        message: "", webhookBody: { From: "", Body: "", MessageSid: id },
        status: "pending", retryCount: 0, createdAt: Timestamp.now(),
      } satisfies WhatsAppQueueDocument);
      return;
    }
    if (existing && item.inboundMs && item.inboundMs > (existing.lastInboundMs || 0)) {
      tx.update(link, { lastInboundMs: item.inboundMs });
    }
    tx.create(db.collection("whatsapp_queue").doc(id), {
      ...item,
      metaUserId,
      createdAt: Timestamp.now(),
    });
  });
}

export async function confirmMetaLink(
  db: FirebaseFirestore.Firestore,
  phone: string,
  linkHash: string,
  inboundMs?: number
): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const request = await validRequest(db, tx, phone, linkHash);
    if (!request) return false;

    const userId = request.id;
    const user = db.collection("users").doc(userId);
    const link = db.collection("whatsapp_meta_links").doc(phone);
    if (!(await tx.get(user)).exists || (await tx.get(link)).exists) return false;

    // Un solo código vigente por usuario y un solo dueño por teléfono.
    const now = Timestamp.now();
    tx.create(link, { userId, linkedAt: now, ...(inboundMs ? { lastInboundMs: inboundMs } : {}) });
    tx.update(user, {
      whatsappMetaPhone: phone,
      whatsappMetaLinkedAt: now,
      updatedAt: now,
    });
    tx.delete(request.ref);
    return true;
  });
}

export async function verifiedMetaUser(
  db: FirebaseFirestore.Firestore,
  phone: string,
  expectedUserId?: string
): Promise<UserData | null> {
  if (!expectedUserId) return null;
  const link = await db.collection("whatsapp_meta_links").doc(phone).get();
  if (link.data()?.userId !== expectedUserId) return null;
  const user = await db.collection("users").doc(expectedUserId).get();
  return user.exists ? { ...user.data(), id: user.id } : null;
}
