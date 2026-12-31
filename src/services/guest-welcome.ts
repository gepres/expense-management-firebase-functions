import type { WhatsAppQueueDocument } from "../types";
import type { Choice, Reply } from "../utils/bot-buttons";
import { MessageParser } from "../utils/message-parser";

type Topic = NonNullable<WhatsAppQueueDocument["guestTopic"]>;

const connect: Choice = { id: "gd_guest_connect", title: "Vincular WhatsApp" };
const pro: Choice = { id: "gd_guest_pro", title: "Conocer PRO" };

// Solo comandos completos. Un saludo seguido de datos personales o importes no abre el menú.
export function guestTopicFor(text: string): Topic | undefined {
  if (text.length > 80) return;
  const command = MessageParser.normalizeForMatching(text)
    .replace(/^[¡!¿?/\s]+|(?:[¡!¿?.,\s]|👋\p{Emoji_Modifier}?)+$/gu, "");
  if (/^(hola(?: gepres(?: design)?)?|inicio|start|hi|menu|ayuda)$/.test(command)) return "welcome";
  if (/^(conectar|vincular)( whatsapp)?$/.test(command)) return "connect";
  if (command === "pro" || command === "conocer pro") return "pro";
  return;
}

// Una invitación retrasada deja de ser útil. Aplicar también al recuperar la cola.
export function recentGuestRequest(inboundMs?: number) {
  const now = Date.now();
  return typeof inboundMs === "number" && Number.isSafeInteger(inboundMs) &&
    inboundMs <= now && now - inboundMs < 15 * 60 * 1000;
}

// WEBAPP_URL también puede apuntar a /cuentas. Los enlaces parten del dominio de la web.
export function webOrigin() {
  return new URL(process.env.WEBAPP_URL || "https://gastos.genaropretill.com").origin;
}

export async function sendGuestReply(
  data: WhatsAppQueueDocument, linked: () => Promise<boolean>, reply: Reply
) {
  if (data.provider !== "meta" || data.metaUserId || data.linkHash || data.farewellUntilMs !== undefined ||
    !data.guestTopic || !recentGuestRequest(data.inboundMs) || await linked()) return "skipped";

  const web = webOrigin();
  let sent: boolean;
  switch (data.guestTopic) {
  case "welcome":
    sent = await reply(
      "👋 ¡Hola! Soy el asistente de *Gepres Design*.\n\n" +
      "Con *Gastos PRO* puedes escribirme «25 taxi», enviarme una foto del recibo o grabar un audio " +
      "para registrar tus gastos. También puedes consultar cuánto llevas gastado.\n\n" +
      "¿Ya tienes PRO? Escribe *conectar* para vincular tu WhatsApp. " +
      "Si quieres conocer el plan, escribe *PRO*.", [connect, pro]);
    break;
  case "connect":
    sent = await reply(
      "🔗 *Vincula tu WhatsApp a Gastos*\n\n" +
      "1. Inicia sesión y abre *Configuración → WhatsApp Bot*.\n" + web + "/configuracion?tab=whatsapp\n" +
      "2. Ingresa tu número de WhatsApp y pulsa *Vincular WhatsApp*.\n" +
      "3. Pulsa *Enviar código por WhatsApp* y envía el mensaje que se abre en este chat.\n\n" +
      "El código dura 10 minutos. No lo compartas. Si necesitas PRO, escribe *PRO*.", [pro]);
    break;
  case "pro":
    sent = await reply(
      "✨ *Gastos PRO* te permite registrar gastos por WhatsApp y ver en qué gastas más con las métricas de IA.\n\n" +
      "¿Es tu primera vez? Crea tu cuenta aquí 👇\n" + web + "/registro\n\n" +
      "Si ya tienes una cuenta gratuita, entra en *Configuración → Perfil* y pulsa " +
      "*Solicitar cuenta PRO*. La solicitud pasa a revisión.\n" + web + "/configuracion?tab=perfil\n\n" +
      "¿Ya tienes PRO? Escribe *conectar*.", [connect]);
    break;
  default:
    return "skipped";
  }
  return sent ? "accepted" : "rejected";
}
