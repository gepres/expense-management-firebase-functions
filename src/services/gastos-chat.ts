import { getFirestore } from "firebase-admin/firestore";
import { Account, PaymentMethod, UserData, WhatsAppQueueDocument } from "../types";
import { buildHelpTopic } from "../config/help";
import { Reply, methodChoices, walletChoices } from "../utils/bot-buttons";
import { localStamp, missingDateNotice, movementHelp, movementIntent, movementLabel,
  normalize, readMovement } from "../utils/gastos-input";
import { ChatActionService } from "./chat-action.service";
import { InferenceService } from "./inference.service";
import { catalogPayment, methodList, pickMethod } from "./payment-catalog";

export const invalidAmount = "No pude separar el importe de la fecha u hora. " +
  "Envía un solo importe positivo, por ejemplo *35,90 comida el 03-11-26 a las 8:14pm*.";
const methods = ["efectivo", "yape", "plin", "transferencia", "tarjeta"];

export function paymentPreference(user: UserData, catalog?: PaymentMethod[]) {
  if (catalog) return user.whatsappExpenseMethod || "efectivo";
  return methods.find((m) => m === user.whatsappExpenseMethod) ?? "efectivo";
}

export async function proposeMovement(user: UserData, account: Account, reply: Reply,
  item: WhatsAppQueueDocument, message: string,
  receipt?: { amount: number; currency?: string; date?: string; missingDate?: boolean }) {
  const move = readMovement(message, item.createdAt.toDate(), receipt?.amount);
  if (!move) {
    await reply(movementHelp);
    return;
  }
  const explicit = /usd|d[oó]lar|\$/i.test(message) ? "USD" : /\b(?:soles?|pen)\b|s\//i.test(message) ? "PEN" : null;
  if ((explicit && explicit !== account.moneda) || (receipt?.currency && receipt.currency !== account.moneda)) {
    await reply("Elige una cuenta de la misma moneda con *usar cuenta nombre*. No registré el movimiento.");
    return;
  }
  if (receipt?.date) move.date = receipt.date;
  const conflict = receipt && move.amount !== receipt.amount ?
    "\n⚠️ La imagen indica " + receipt.amount.toFixed(2) + ". Revisa el importe escrito." : "";
  const dateNotice = receipt?.missingDate ? "\n⚠️ " + missingDateNotice : "";
  await new ChatActionService(user.id, item).propose({
    kind: "movement", accountId: account.id, currency: account.moneda, move,
  }, "*" + movementLabel(move) + "*\n" + account.nombre + " · " + account.moneda + " " +
    move.amount.toFixed(2) + "\n" + localStamp(move.date) + "\n" + move.description + conflict + dateNotice +
    "\nSolo se actualizará tu registro en Gastos. Esto no hace operaciones bancarias.", reply);
}

export async function handleGastosCommand(
  user: UserData, account: Account | null, reply: Reply, item: WhatsAppQueueDocument, text: string
): Promise<boolean> {
  const key = normalize(text);
  const actions = new ChatActionService(user.id, item);
  if (await actions.handleResponse(text, reply)) return true;
  const report = /^(?:(?:reportar error|reportar|sugerir)(?: una)?(?: mejora)?|mejora|sugerencia)\b[\s:,-]*/i;
  const feedback = report.exec(text);
  if (feedback) {
    const body = text.slice(feedback[0].length).trim();
    if (body.length < 5) await reply(buildHelpTopic("mejoras"));
    else if (/\b(?:\d[\s-]*){8,}\b|\S+@\S+\.\S+|vincular\s+\w+|contrase[ñn]a\s*[:=]/i.test(body)) {
      await reply("Retira los teléfonos, códigos, correos o claves y escribe *mejora* con tu idea.");
    } else {
      await actions.propose({ kind: "feedback", body }, "¿Compartir esta sugerencia con el equipo de Gastos?\n\n" +
        body + "\n\nSe enviará solo este texto. No incluyas información privada.", reply);
    }
    return true;
  }
  const pref = /^(?:pago habitual|configurar pago|metodo habitual) (.+)$/.exec(key);
  if (pref || /^(?:configurar pago|pago habitual|metodo habitual|configurar bolsillo)$/.test(key)) {
    const catalog = await new InferenceService().getPaymentMethods(user.id);
    if (!catalog.length) {
      await reply("Configura tus métodos de pago en Gastos antes de elegir uno habitual.");
      return true;
    }
    if (!pref) {
      const current = paymentPreference(user, catalog);
      const active = catalog.find((m) => m.id === current)?.nombre ??
        (current === "tarjeta" ? "Tarjeta según la cuenta" : "sin configurar");
      const buttons = methodChoices.filter((c) => {
        const payment = catalogPayment(c.title, catalog);
        return payment.source === "text" && payment.options.length > 0;
      });
      await reply("Tu método habitual es *" + active + "*.\n" + methodList(catalog) +
        "\nEscribe *pago habitual* y el nombre o número de la lista.", buttons);
      return true;
    }
    const value = pref[1] === "bolsillo" ? "efectivo" : pref[1];
    const method = value === "tarjeta" ? undefined : pickMethod(value, catalog);
    const cardGroup = value === "tarjeta" && catalogPayment(value, catalog).options.length > 0;
    if (!method && !cardGroup) {
      await reply("Elige uno de tus métodos con *pago habitual* y su número.\n" + methodList(catalog));
    } else {
      await getFirestore().collection("users").doc(user.id).update({ whatsappExpenseMethod: method?.id ?? "tarjeta" });
      await reply("Usaré *" + (method?.nombre ?? "tarjeta según la cuenta") +
        "* cuando omitas el método. Puedes cambiarlo con *configurar pago*.");
    }
    return true;
  }
  if (!account) return false;
  if (/^(?:saldo|mi saldo|bolsillo|efectivo|saldo bolsillo|mi bolsillo)$/.test(key)) {
    const unit = account.moneda + " ";
    await reply("*" + account.nombre + "*\nBanco · " + unit + (account.bankBalance ?? 0).toFixed(2) +
      "\nBolsillo · " + unit + (account.cashBalance ?? 0).toFixed(2) + "\nTotal · " + unit + account.saldo.toFixed(2) +
      "\n\nEscribe *ayuda movimientos*, *configurar pago* o *mis cuentas*.", walletChoices);
    return true;
  }
  if (movementIntent(text)) {
    await proposeMovement(user, account, reply, item, text);
    return true;
  }
  if (/^(?:transferir|transferencia|transferi|transfiere)\b/.test(key)) {
    await reply("Las transferencias entre cuentas se registran en la app, en *Cuentas*. " +
      "Para llevar dinero al bolsillo escribe *retirar 50*.");
    return true;
  }
  return false;
}
