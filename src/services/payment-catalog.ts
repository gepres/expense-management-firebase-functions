import type { PaymentMethod } from "../types";
import type { Choice } from "../utils/bot-buttons";

type CardType = "credit" | "debit";
type Source = "text" | "inferred" | "fallback";
export type Decision = { source: Source; options: PaymentMethod[]; warning?: string };
const clean = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "")
  .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const contains = (s: string, phrase: string) => phrase && (" " + s + " ").includes(" " + phrase + " ");
const aliases = (m: PaymentMethod) => [clean(m.nombre), clean(m.id)].filter(Boolean);
const cardKind = (s: string): CardType | undefined => {
  if (/\b(credito|credit)\b/.test(s)) return "credit";
  if (/\b(debito|debit)\b/.test(s)) return "debit";
  return undefined;
};
const kindOf = (m: PaymentMethod) => cardKind(aliases(m).join(" "));
const isCard = (m: PaymentMethod) => !!kindOf(m) || /\b(tarjeta|card)\b/.test(aliases(m).join(" "));

export function listedMethod(doc: FirebaseFirestore.DocumentSnapshot, userId?: string): PaymentMethod | null {
  const d = doc.data();
  if (!d || (userId && d.userId && d.userId !== userId) || d.archived || d.status === "inactive" ||
    d.active === false || d.activo === false || d.enabled === false || d.isActive === false ||
    d.status === "archived" || d.deletedAt || typeof d.nombre !== "string" || !d.nombre.trim()) return null;
  return { id: doc.id, nombre: d.nombre.trim() };
}

export async function methodStillAvailable(
  tx: FirebaseFirestore.Transaction, db: FirebaseFirestore.Firestore,
  userId: string, id: string, expectedName?: string
) {
  if (!id || id.includes("/")) return false;
  const ref = db.collection("users").doc(userId).collection("paymentMethods").doc(id);
  const method = listedMethod(await tx.get(ref), userId);
  return !!method && (!expectedName || method.nombre === expectedName);
}

export function conflictingCard(method: PaymentMethod, type?: CardType) {
  return type && kindOf(method) && type !== kindOf(method) ?
    "El método indicado difiere del tipo de tarjeta de esta cuenta. Revisa la cuenta antes de confirmar." : undefined;
}

// No hay un identificador universal para «tarjeta». Los alias solo seleccionan documentos existentes.
function candidates(s: string, methods: PaymentMethod[], type?: CardType): PaymentMethod[] | undefined {
  if (!s) return;
  const card = /\b(tarjeta|credito|debito|credit|debit)\b/.test(s);
  const kinds = [/\b(credito|credit)\b/.test(s), /\b(debito|debit)\b/.test(s)];
  const explicit = cardKind(s);
  const groups = new Set<PaymentMethod>();
  const hits = methods.flatMap((m) => aliases(m)
    .filter((a) => /[a-z]/.test(a) && contains(s, a)).map((a) => ({ m, a })));
  // «Tarjeta de crédito Visa» tiene prioridad sobre «tarjeta de crédito» y «tarjeta».
  for (const { m, a } of hits) {
    if (hits.some((h) => h.a !== a && contains(h.a, a))) continue;
    if (isCard(m) && (a === "tarjeta" || (explicit && explicit !== kindOf(m)))) continue;
    groups.add(m);
  }
  if (card) {
    const cards = methods.filter(isCard);
    const selected = Array.from(groups).filter(isCard);
    if (kinds.every(Boolean)) {
      cards.filter((m) => kindOf(m)).forEach((m) => groups.add(m));
    } else if (!selected.length) {
      const wanted = explicit || type;
      const filtered = wanted ? cards.filter((m) => kindOf(m) === wanted) : cards;
      if (!filtered.length) return [];
      filtered.forEach((m) => groups.add(m));
    }
  }
  if (contains(s, "bolsillo") || contains(s, "efectivo")) {
    const cash = methods.find((m) => m.id === "efectivo");
    // El proyector solo descuenta el bolsillo con el ID canónico.
    if (!cash) return [];
    for (const m of groups) {
      if (m.id !== "efectivo" && clean(m.nombre) === "efectivo") groups.delete(m);
    }
    groups.add(cash);
  }
  if (groups.size || card || /\b(yape|plin|transferencia)\b/.test(s)) return Array.from(groups);
  return;
}

export function catalogPayment(text: string, methods: PaymentMethod[], hint?: string,
  type?: CardType, preference = "efectivo"): Decision {
  const direct = candidates(clean(text), methods, type);
  const source = direct ? "text" : hint?.trim() ? "inferred" : "fallback";
  let options = direct;
  if (!options && source === "inferred") options = candidates(clean(hint!), methods, type) ?? [];
  if (!options) {
    options = preference === "tarjeta" ? candidates("tarjeta", methods, type) :
      methods.filter((m) => m.id === preference);
  }
  if (!options?.length) return { source, options: [] };
  const warning = options.length === 1 ? conflictingCard(options[0], type) : undefined;
  return { source, options, ...(warning ? { warning } : {}) };
}

export const unavailable = "No guardé el gasto. Revisa tus métodos de pago en Gastos y vuelve a enviarlo.";
export function methodList(methods: PaymentMethod[]) {
  return methods.map((m, i) => (i + 1) + ". " + m.nombre).join("\n");
}

export function askMethod(methods: PaymentMethod[], key: string, preview: string) {
  const names = methods.map((m) => m.nombre.replace(/\s+/g, " ").trim());
  const distinct = new Set(names.map(clean)).size === names.length;
  const choices: Choice[] = names.length <= 3 ? names.map((name, i) => ({
    id: "gd_pay_" + (i + 1) + "_" + key,
    title: distinct && name && name.length <= 20 ? name : "Opción " + (i + 1),
  })) : [];
  return {
    message: "*¿Con qué pagaste?*\n" + preview + "\n\n" + methodList(methods) +
      "\n\nElige el número o escribe el nombre. También puedes responder *cancelar*. Aún no guardé el gasto.",
    choices,
  };
}

export function pickMethod(message: string, methods: PaymentMethod[]) {
  const text = clean(message);
  if (/^\d{1,3}$/.test(text)) return methods[Number(text) - 1];
  const exact = methods.filter((m) => aliases(m).includes(text));
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const kind = cardKind(text);
  const matches = kind && /^(?:tarjeta (?:de )?)?(?:credito|debito)$/.test(text) ?
    methods.filter((m) => kindOf(m) === kind) : [];
  return matches.length === 1 ? matches[0] : undefined;
}
