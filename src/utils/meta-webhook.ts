import { choiceCommand } from "./bot-buttons";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { WhatsAppQueueDocument } from "../types";
import { isValidAudioType, isValidImageType } from "./media-types";

type MetaMessage = {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  interactive?: { type?: string; button_reply?: { id?: string }; list_reply?: { id?: string } };
  image?: { id?: string; mime_type?: string; caption?: string };
  audio?: { id?: string; mime_type?: string };
};

type MetaChange = {
  field?: string;
  value?: {
    metadata?: { phone_number_id?: string };
    messages?: MetaMessage[];
  };
};

type MetaEvent = {
  object?: string;
  entry?: { changes?: MetaChange[] }[];
};

export function metaChallenge(
  query: Record<string, unknown>,
  token: string
): string | null {
  const challenge = query["hub.challenge"];
  if (!token || query["hub.mode"] !== "subscribe" ||
      query["hub.verify_token"] !== token || typeof challenge !== "string") {
    return null;
  }
  return challenge;
}

export function validMetaSignature(
  body: Buffer,
  signature: string | undefined,
  secret: string
): boolean {
  if (!secret || !signature || !/^sha256=[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

// El id del mensaje de Meta es opaco y puede contener separadores de ruta.
export function metaQueueId(messageId: string): string {
  return "meta_" + createHash("sha256").update(messageId).digest("hex");
}

export function metaQueueItems(
  event: MetaEvent,
  phoneId: string
): Omit<WhatsAppQueueDocument, "createdAt">[] {
  const items: Omit<WhatsAppQueueDocument, "createdAt">[] = [];
  if (!phoneId || event?.object !== "whatsapp_business_account" || !Array.isArray(event.entry)) {
    return items;
  }
  for (const entry of event.entry) {
    if (!Array.isArray(entry?.changes)) continue;
    for (const change of entry.changes) {
      const value = change?.value;
      // No procesar estados de entrega, historial ni ecos de la app Business.
      if (change?.field !== "messages" || value?.metadata?.phone_number_id !== phoneId ||
          !Array.isArray(value.messages)) continue;
      for (const msg of value.messages) {
        if (!msg?.id || typeof msg.id !== "string" || typeof msg.from !== "string" ||
            !/^[1-9]\d{6,14}$/.test(msg.from)) continue;

        const selected = msg.type === "interactive" ? choiceCommand(
          msg.interactive?.type === "button_reply" ? msg.interactive.button_reply?.id :
            msg.interactive?.type === "list_reply" ? msg.interactive.list_reply?.id : undefined
        ) : null;
        if (msg.type === "interactive" && !selected) continue;
        const body = selected ?? (msg.type === "text" ? msg.text?.body : msg.image?.caption);
        const media = msg.type === "image" ? msg.image : msg.type === "audio" ? msg.audio : undefined;
        const mime = media?.mime_type?.split(";")[0].trim().toLowerCase();
        if (msg.type === "text" || selected) {
          if (typeof body !== "string" || !body.trim()) continue;
        } else {
          if (!media?.id || !/^\d+$/.test(media.id) || !mime) continue;
          if (msg.type === "image" ? !isValidImageType(mime) : !isValidAudioType(mime)) continue;
        }
        const phoneNumber = "+" + msg.from;
        const text = typeof body === "string" ? body : "";
        const clean = text.trim();
        // Algunos clientes de WhatsApp sustituyen cada emoji por U+FFFD al abrir wa.me.
        // Normalizar solo la decoración del texto preparado, nunca el interior del código.
        const intro = "¡Hola, Gepres Design! Quiero conectar mi WhatsApp a Gastos para registrar mis movimientos.";
        const greeting = clean.replace(/\s+/gu, " ").replace(/^(?:👋|\uFFFD{1,3})\uFE0F?\s*/u, "");
        const prepared = greeting.startsWith(intro);
        const command = prepared ? greeting.slice(intro.length).trim()
          .replace(/^(?:💸|\uFFFD{1,3})\uFE0F?\s*/u, "")
          .replace(/^(?:🔐|\uFFFD{1,3})\uFE0F?\s*/u, "") : clean;
        const askHow = /^vincular(?:\s+whatsapp)?$/i.test(clean);
        const linking = msg.type === "text" && (prepared || (!askHow && /^vincular\b/i.test(command)));
        const code = linking ?
          /^(?:vincular\s+|Código de vinculación:\s*)([a-f0-9]{32})$/iu.exec(command)?.[1] :
          undefined;
        if (!code && (linking || /[a-f0-9]{32}/i.test(text))) continue;
        const sent = Number(msg.timestamp) * 1000;
        const inboundMs = Number.isSafeInteger(sent) && sent > 0 && sent <= Date.now() + 60000 ?
          Math.min(Date.now(), sent) : undefined;
        const message = code ? "vincular" : text;
        items.push({
          provider: "meta",
          ...(inboundMs ? { inboundMs } : {}),
          ...(code ? { linkHash: createHash("sha256").update(code.toLowerCase()).digest("hex") } : {}),
          phoneNumber,
          message,
          status: "pending",
          retryCount: 0,
          webhookBody: {
            From: "whatsapp:" + phoneNumber,
            Body: message,
            MessageSid: msg.id,
            ...(media && mime ? {
              MetaMediaId: media.id,
              NumMedia: "1",
              MediaContentType0: mime,
            } : {}),
          },
        });
      }
    }
  }
  return items;
}
