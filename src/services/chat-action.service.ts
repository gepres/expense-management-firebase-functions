import { createHash } from "node:crypto";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { ExpenseData, PaymentMethod, WhatsAppQueueDocument } from "../types";
import { Choice, confirmChoices, Reply } from "../utils/bot-buttons";
import { askMethod, conflictingCard, methodStillAvailable, pickMethod, unavailable } from "./payment-catalog";
import { Movement, movementLabel, splitBalances } from "../utils/gastos-input";
import { MessageParser } from "../utils/message-parser";
import { triggerBalanceProjection } from "./balance-projector.service";
import { LearningLogService } from "./learning-log.service";

type Action =
  | { kind: "movement"; accountId: string; currency: string; move: Movement }
  | { kind: "expense"; expense: ExpenseData; input: string; channel: "text" | "image" | "audio";
      options?: PaymentMethod[]; preview?: string; paymentName?: string; cardType?: "debit" | "credit" | null }
  | { kind: "edit"; expenseId: string; previous: number; amount: number | null }
  | { kind: "feedback"; body: string };

interface Draft {
  key: string;
  owner: string;
  received: number;
  expires: number;
  action: Action;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);
const expired = "Esta confirmación ya no está disponible. Revisa tu último registro antes de intentarlo otra vez.";
const notCurrent = "La cuenta o el gasto cambió. Revisa los datos en Gastos y vuelve a intentarlo.";
type Result = { message: string; choices?: Choice[]; expense?: Extract<Action, {kind: "expense"}>; id?: string };

// Una acción por usuario y canal. El cliente web no puede escribir en esta colección.
// Se consume en la misma transacción que el movimiento, incluso con entregas repetidas.
export class ChatActionService {
  constructor(private uid: string, private item: WhatsAppQueueDocument, private db = getFirestore()) {}

  private get owner() {
    return hash([this.uid, this.item.provider ?? "twilio", this.item.phoneNumber].join(":"));
  }

  private get pending() {
    return this.db.collection("whatsapp_actions").doc(this.owner);
  }

  async propose(action: Action, preview: string, reply: Reply) {
    const key = hash(this.owner + this.item.webhookBody.MessageSid);
    const received = this.item.createdAt.toMillis();
    const draft: Draft = { key, owner: this.owner, received, expires: received + 600000, action };
    const valid = await this.db.runTransaction(async (tx) => {
      const current = (await tx.get(this.pending)).data();
      if (draft.expires < Date.now() || (current && current.received > received)) return false;
      tx.set(this.pending, draft);
      return true;
    });
    if (!valid) return reply(expired);
    if (action.kind === "expense" && action.options) {
      const prompt = askMethod(action.options, key, preview);
      return reply(prompt.message, prompt.choices);
    }
    return reply(preview + "\n\nResponde *sí* o *no* en 10 minutos.", confirmChoices(key));
  }

  async handleResponse(message: string, reply: Reply): Promise<boolean> {
    const selected = /^gd_(yes|no)_([a-f0-9]{24})$/.exec(message);
    const payment = /^gd_pay_([1-3])_([a-f0-9]{24})$/.exec(message);
    const answer = selected?.[1] ?? MessageParser.parseConfirmation(message);
    const ref = this.pending;
    const result = await this.db.runTransaction(async (tx): Promise<Result | null> => {
      const draft = (await tx.get(ref)).data() as Draft | undefined;
      if (!draft || draft.owner !== this.owner || (selected && selected[2] !== draft.key) ||
          this.item.createdAt.toMillis() < draft.received) {
        return answer || payment ? { message: expired } : null;
      }
      const action = draft.action;
      const choosing = action.kind === "expense" && !!action.options;
      if (payment && (!choosing || payment[2] !== draft.key)) return { message: expired };
      if (draft.expires <= Date.now() || answer === "no" || (!choosing && !answer)) {
        tx.delete(ref);
        if (!answer && !payment && !choosing) return null;
        return { message: draft.expires <= Date.now() ? expired : "Cancelado. Tus datos siguen igual." };
      }
      if (this.item.provider === "meta") {
        const link = (await tx.get(this.db.collection("whatsapp_meta_links").doc(this.item.phoneNumber))).data();
        if (link?.userId !== this.uid || link.linkedAt.toMillis() > draft.received) return { message: expired };
      }
      if (action.kind === "expense" && action.options) {
        const method = pickMethod(payment?.[1] ?? message, action.options);
        if (!method) {
          if (answer || /^\d{1,3}$/.test(message) || /^(tarjeta|cr[eé]dito|d[eé]bito)$/i.test(message)) {
            return askMethod(action.options, draft.key, action.preview ?? "");
          }
          // Una nueva instrucción reemplaza la selección pendiente.
          tx.delete(ref);
          return null;
        }
        const account = (await tx.get(this.db.collection("accounts").doc(action.expense.accountId!))).data();
        if (!account || account.userId !== this.uid || account.status !== "active" ||
          account.currency !== action.expense.moneda || (account.cardType ?? null) !== action.cardType ||
          !await methodStillAvailable(tx, this.db, this.uid, method.id, method.nombre)) {
          tx.delete(ref);
          return { message: unavailable };
        }
        const key = hash(draft.key + ":" + method.id);
        const expense = { ...action.expense, metodoPago: method.id, paymentMethodSource: "text" as const };
        const next: Action = { kind: "expense", expense, paymentName: method.nombre,
          input: action.input, channel: action.channel, cardType: action.cardType };
        tx.set(ref, { ...draft, key, action: next });
        const warning = conflictingCard(method, account.cardType);
        const summary = "*¿Guardar este gasto?*\n" + action.preview + "\nPago · " + method.nombre +
          (method.id === "efectivo" ? " (bolsillo)" : " (banco)") + (warning ? "\n⚠️ " + warning : "");
        return { message: summary + "\n\nResponde *sí* o *no*.", choices: confirmChoices(key) };
      }
      const outcome = await this.apply(tx, draft);
      tx.delete(ref);
      return outcome;
    });
    if (!result) return false;
    if (result.expense && result.id) {
      const { expense, input, channel } = result.expense;
      triggerBalanceProjection(result.id);
      await new LearningLogService().append(this.uid, {
        expenseId: result.id, type: "classification",
        input: { raw: input, normalized: MessageParser.normalizeForMatching(input), channel },
        decision: { field: "categoria", value: expense.categoria, source: "default" },
      });
    }
    await reply(result.message, result.choices);
    return true;
  }

  private async apply(tx: FirebaseFirestore.Transaction, draft: Draft): Promise<Result> {
    const a = draft.action;
    const now = Timestamp.now();
    const id = "wa_" + draft.key;
    if (a.kind === "edit") {
      const expense = this.db.collection("expenses").doc(a.expenseId);
      const d = (await tx.get(expense)).data();
      if (!d || d.userId !== this.uid || d.monto !== a.previous ||
          (d.balanceApplied !== true && d.balanceApplied !== false)) {
        return { message: "Revisa y modifica ese gasto desde la app. No hice cambios." };
      }
      if (d.balanceApplied === true) {
        const account = this.db.collection("accounts").doc(d.accountId);
        const data = (await tx.get(account)).data();
        if (!data || data.userId !== this.uid || data.currency !== d.moneda || data.status === "archived") {
          return { message: notCurrent };
        }
        const field = d.metodoPago === "efectivo" ? "cashBalance" : "bankBalance";
        const next = Math.round((data[field] + d.monto - (a.amount ?? 0)) * 100) / 100;
        if (!Number.isFinite(next)) return { message: notCurrent };
        tx.update(account, { [field]: next, updatedAt: now });
      }
      if (a.amount === null) tx.delete(expense);
      else tx.update(expense, { monto: a.amount, amountFlagged: false, updatedAt: now });
      return { message: a.amount === null ? "Eliminé el gasto." :
        "Corregí el gasto a " + d.moneda + " " + a.amount.toFixed(2) + "." };
    }
    const collection = a.kind === "feedback" ? "whatsapp_feedback" :
      a.kind === "movement" ? "cash-movements" : "expenses";
    const ref = this.db.collection(collection).doc(id);
    if ((await tx.get(ref)).exists) return { message: "Esta solicitud ya se registró una vez." };
    if (a.kind === "feedback") {
      tx.create(ref, { body: a.body, status: "open", createdAt: now, product: "gastos" });
      return { message: "Gracias. Registré tu sugerencia con el código " + id.slice(3, 11).toUpperCase() + "." };
    }
    const accountId = a.kind === "expense" ? a.expense.accountId : a.accountId;
    if (!accountId) return { message: notCurrent };
    const account = this.db.collection("accounts").doc(accountId);
    const data = (await tx.get(account)).data();
    const currency = a.kind === "expense" ? a.expense.moneda : a.currency;
    if (!data || data.userId !== this.uid || data.status === "archived" || data.currency !== currency) {
      return { message: notCurrent };
    }
    if (a.kind === "expense") {
      const e = a.expense;
      if (e.userId !== this.uid || !Number.isFinite(e.monto) || e.monto <= 0) return { message: notCurrent };
      if (a.cardType !== undefined && a.cardType !== (data.cardType ?? null)) return { message: notCurrent };
      if (data.status !== "active" ||
        !await methodStillAvailable(tx, this.db, this.uid, e.metodoPago, a.paymentName)) {
        return { message: unavailable };
      }
      tx.create(ref, {
        ...e, fecha: Timestamp.fromDate(new Date(e.fecha)), balanceApplied: false, createdAt: now, updatedAt: now,
      });
      return { expense: a, id, message: "✅ Guardé " + e.descripcion + " · " + currency + " " + e.monto.toFixed(2) +
        " en " + data.name + " con " + (a.paymentName ?? e.metodoPago) + ". El saldo se actualizará por separado." };
    }
    const move = a.move;
    const balances = splitBalances(data.bankBalance, data.cashBalance, move);
    if (!balances) return { message: "Revisa el saldo disponible con *saldo*. El movimiento no se registró." };
    tx.create(ref, {
      userId: this.uid, accountId, currency, type: move.type, amount: move.amount,
      date: Timestamp.fromDate(new Date(move.date)), description: move.description,
      ...(move.type === "income" ? { source: "unspecified", destination: move.destination } : {}),
      createdAt: now, updatedAt: now,
    });
    tx.update(account, { ...balances, updatedAt: now });
    return { message: "✅ " + movementLabel(move) + " · " + currency + " " + move.amount.toFixed(2) +
      "\n" + data.name + " · Banco " + balances.bankBalance.toFixed(2) +
      " · Bolsillo " + balances.cashBalance.toFixed(2) };
  }
}
