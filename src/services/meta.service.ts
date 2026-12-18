import { Choice } from "../utils/bot-buttons";
import * as logger from "firebase-functions/logger";
import { isValidAudioType, isValidImageType } from "../utils/media-types";

const graph = "https://graph.facebook.com/v27.0";
const maxAttachmentSize = 16 * 1024 * 1024;

function credentials() {
  const token = process.env.META_ACCESS_TOKEN;
  const phoneId = process.env.META_PHONE_NUMBER_ID;
  if (!token || !phoneId || !/^\d+$/.test(phoneId)) {
    throw new Error("Configuración de WhatsApp Cloud API incompleta");
  }
  return { phoneId, authorization: "Bearer " + token };
}

// Una respuesta fallida nunca debe provocar que se ejecute otra vez un gasto.
export async function sendMetaMessage(to: string, message: string, choices?: Choice[]): Promise<boolean> {
  const { phoneId, authorization } = credentials();
  const digits = to.replace(/^\+/, "");
  if (!/^[1-9]\d{6,14}$/.test(digits)) throw new Error("Número de WhatsApp inválido");

  try {
    const characters = Array.from(message);
    if (choices?.length && choices.length <= 3 && characters.length <= 1024) {
      const response = await fetch(graph + "/" + phoneId + "/messages", {
        method: "POST",
        headers: { "Authorization": authorization, "Content-Type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          messaging_product: "whatsapp", to: digits, type: "interactive",
          interactive: {
            type: "button", body: { text: message },
            action: { buttons: choices.map(({ id, title }) => ({ type: "reply", reply: { id, title } })) },
          },
        }),
      });
      if (response.ok) return true;
      // Las instrucciones siempre permiten responder por texto.
      logger.warn("Meta rechazó botones. Enviando texto", { status: response.status });
    }
    for (let offset = 0; offset < characters.length; offset += 4096) {
      const response = await fetch(graph + "/" + phoneId + "/messages", {
        method: "POST",
        headers: { "Authorization": authorization, "Content-Type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: digits,
          type: "text",
          text: { preview_url: false, body: characters.slice(offset, offset + 4096).join("") },
        }),
      });
      if (!response.ok) {
        logger.error("Meta rechazó el mensaje", { status: response.status });
        return false;
      }
    }
    return true;
  } catch {
    logger.error("Falló el envío a WhatsApp Cloud API");
    return false;
  }
}

export async function downloadMetaMedia(mediaId: string) {
  const { phoneId, authorization } = credentials();
  if (!/^\d+$/.test(mediaId)) return null;
  const headers = { Authorization: authorization };
  const metadata = await fetch(graph + "/" + mediaId + "?phone_number_id=" + phoneId, {
    headers, redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!metadata.ok) {
    throw Object.assign(new Error("Error consultando el adjunto de Meta"), { status: metadata.status });
  }
  const info = await metadata.json() as { url?: string; file_size?: number; mime_type?: string };
  if (!info.url || (info.file_size ?? 0) > maxAttachmentSize) return null;
  const url = new URL(info.url);
  if (url.protocol !== "https:" || url.hostname !== "lookaside.fbsbx.com") return null;

  const response = await fetch(url, {
    headers, redirect: "error", signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) {
    throw Object.assign(new Error("Error descargando el adjunto de Meta"), { status: response.status });
  }
  const mimeType = (info.mime_type || response.headers.get("content-type") || "")
    .split(";")[0].trim().toLowerCase();
  if (!isValidAudioType(mimeType) && !isValidImageType(mimeType)) return null;
  if (!response.body) return null;
  const reader = response.body.getReader();
  let length = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > maxAttachmentSize) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  if (!length) return null;
  return { base64: Buffer.concat(chunks).toString("base64"), mimeType };
}
