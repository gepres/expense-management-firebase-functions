// Los números de una fecha u hora nunca compiten con el importe.
const months = "enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre".split(" ");
const numericDate = /\b(?:el\s+)?(?:(\d{4})-(\d{1,2})-(\d{1,2})|(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2}))\b/i;
const namedDate = new RegExp(
  "\\bel\\s+(\\d{1,2})\\s+de\\s+(" + [...months, "setiembre"].join("|") + ")\\b", "i"
);
const relative = /\b(antes de ayer|anteayer|ayer|hoy)\b/i;
const clock = /\b(?:a\s+las?\s+)?(\d{1,2})(?::(\d{1,2})\s*([ap]\.?\s*m\.?)?|\s*([ap]\.?\s*m\.?))(?=$|[\s.,!?])/i;
const limaOffset = 5 * 3600000;

export function readWhen(input: string, now = new Date()) {
  const local = new Date(now.getTime() - limaOffset);
  let y = local.getUTCFullYear();
  let m = local.getUTCMonth() + 1;
  let day = local.getUTCDate();
  let hour = local.getUTCHours();
  let min = local.getUTCMinutes();
  const date = input.match(numericDate);
  const named = input.match(namedDate);
  const rel = input.match(relative);
  const time = input.match(clock);
  const bad = { clean: input, invalid: true, date: null };
  if ([date, named, rel].filter(Boolean).length > 1) return bad;
  if (date) {
    y = Number(date[1] || date[6]);
    if (date[6]?.length === 2) y += 2000;
    m = Number(date[2] || date[5]);
    day = Number(date[3] || date[4]);
  } else if (named) {
    m = months.indexOf(named[2].toLowerCase().replace("setiembre", "septiembre")) + 1;
    day = Number(named[1]);
    if (m > local.getUTCMonth() + 1 || (m === local.getUTCMonth() + 1 && day > local.getUTCDate())) y--;
  } else if (rel) {
    const r = rel[1].toLowerCase();
    local.setUTCDate(day - (r === "hoy" ? 0 : r === "ayer" ? 1 : 2));
    y = local.getUTCFullYear();
    m = local.getUTCMonth() + 1;
    day = local.getUTCDate();
  }
  if (time) {
    hour = Number(time[1]);
    min = Number(time[2] || 0);
    const ap = (time[3] || time[4] || "").toLowerCase();
    if (min > 59 || hour > 23 || (ap && (!hour || hour > 12))) return bad;
    if (ap) hour = hour % 12 + (ap.startsWith("p") ? 12 : 0);
  }
  const wall = new Date(Date.UTC(y, m - 1, day, hour, min));
  if (wall.getUTCFullYear() !== y || wall.getUTCMonth() !== m - 1 || wall.getUTCDate() !== day) return bad;
  const clean = input.replace(numericDate, " ").replace(namedDate, " ").replace(relative, " ")
    .replace(clock, " ").replace(/\s+/g, " ").trim();
  if (numericDate.test(clean) || namedDate.test(clean) || clock.test(clean) ||
    /\d+:\d+|\d+[/-]\d+[/-]\d+|\ba las?\s+\d/.test(clean)) return bad;
  return { clean, invalid: false, date: date || named || rel || time ? new Date(wall.getTime() + limaOffset) : null };
}

export function localStamp(value: string) {
  const d = new Date(new Date(value).getTime() - limaOffset);
  const pad = (v: number) => String(v).padStart(2, "0");
  return pad(d.getUTCDate()) + "/" + pad(d.getUTCMonth() + 1) + "/" + d.getUTCFullYear() +
    " " + pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()) + " (Perú)";
}

export const normalize = (s: string) =>
  s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim().replace(/^\//, "");

export function readInput(text: string, now = new Date()) {
  const when = readWhen(text, now);
  const clean = when.clean.replace(/(\d)\s+soles?\s+con\s+(\d{1,2})\s+c[eé]ntimos?/i,
    (_, n, cents) => n + "." + cents.padStart(2, "0"));
  const numbers = clean.match(/-?\d+(?:[.,]\d+)*/g) || [];
  const raw = numbers[0] || "";
  const amount = Number(raw.replace(",", "."));
  const invalid = when.invalid || numbers.length > 1 || (raw !== "" &&
    (!/^\d+(?:[.,]\d{1,2})?$/.test(raw) || amount <= 0 || !Number.isSafeInteger(Math.round(amount * 100))));
  const description = clean.replace(raw, " ")
    .replace(/\b(?:gast[eé]|pagu[eé]|gasto|soles?|pen|usd)(?=$|[\s.,])|s\/\.?|\$/gi, " ")
    .replace(/\s+/g, " ").replace(/^[ .,;:-]+|[ .,;:-]+$/g, "").replace(/^(?:en|por|de)\s+/i, "").trim();
  return { amount, description, invalid, date: when.date };
}

// Las abreviaturas solo se interpretan en el campo de fecha de la foto, nunca en importes o conceptos.
const weekdays = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];
// Algunos vouchers imprimen la fecha en inglés. «Mar» se lee antes en español.
const englishDays = "sunday monday tuesday wednesday thursday friday saturday".split(" ");
const englishMonths = ("january february march april may june july august september " +
  "october november december").split(" ");

function nameIndex(value: string, ...lists: string[][]) {
  for (const list of lists) {
    const index = list.findIndex((name) => name === value || name.slice(0, 3) === value);
    if (index >= 0) return index;
  }
  return -1;
}

function receiptCalendar(value: string, now: Date): Date | null {
  const parts = value.replace(/\b(?:el|de|del)\b/g, " ")
    // «22DIC26» llega sin espacios en algunos vouchers.
    .replace(/\b(\d{1,2})([a-z]{3,10})(\d{4}|\d{2})?\b/, "$1 $2 $3")
    .split(/[\s/-]+/).filter(Boolean);
  if (parts.length === 1 && relative.test(parts[0])) return readWhen(parts[0], now).date;
  // «Hoy, 28 dic» se refiere al día de la captura. La fecha impresa es la que cuenta.
  if (parts.length > 1 && relative.test(parts[0])) parts.shift();
  // «Mar 22 Dic» empieza con martes. En «22 Mar» y «Mar 22 2026» el mes es marzo.
  const monthFirst = parts.length === 3 && /^\d{1,2}$/.test(parts[1]) && /^\d{4}$/.test(parts[2]);
  const weekday = monthFirst ? -1 : nameIndex(parts[0] ?? "", weekdays, englishDays);
  if (weekday >= 0) parts.shift();
  if (parts.length !== 2 && parts.length !== 3) return null;
  if (/^\d{4}$/.test(parts[0])) parts.reverse();
  if (/^[a-z]+$/.test(parts[0])) parts.splice(0, 2, parts[1], parts[0]);
  const [d, month, year] = parts;
  if (!/^\d{1,2}$/.test(d) || (year && !/^(?:\d{2}|\d{4})$/.test(year))) return null;
  const name = month.replace(/^set(iembre)?$/, "sep").replace(/^sept$/, "sep");
  const m = /^\d{1,2}$/.test(month) ? Number(month) :
    nameIndex(name, months, englishMonths) + 1;
  if (!m || m > 12) return null;

  // La misma regla de año que en «el 22 de diciembre», anclada al mensaje y no al momento del reintento.
  const stamp = year ? d + "/" + m + "/" + year : "el " + d + " de " + months[m - 1];
  const date = readWhen(stamp, now).date;
  if (!date || (weekday >= 0 && new Date(date.getTime() - limaOffset).getUTCDay() !== weekday)) return null;
  return date;
}

export const missingDateNotice = "No vi la fecha en la foto. Usé la del envío. " +
  "Si no es correcta, cancela y reenvía la foto con la fecha.";

function receiptTimestamp(raw: string, caption: string, written: Date | null, now: Date) {
  const text = normalize(raw).replace(/(\d)t(?=\d)/, "$1 ").replace(/[|¦·,–—]/g, " ")
    .replace(/\b(?:fecha|hora)\b\s*:?/g, " ")
    .replace(/(\d:\d{2})\s*(?:hrs?|h|horas)\b/, "$1")
    // El OCR puede transcribir la barra entre el mes y la hora como «1», «I» o «l».
    .replace(/([a-z])\.?\s+[1il]\s+(?=\d{1,2}:)/, "$1 ")
    .replace(/(\d)\.(?=\d)/g, "$1/")
    .replace(/(\d{1,2}:\d{2}):[0-5]\d\b/, "$1").replace(/\./g, "").trim();
  const time = text.match(clock)?.[0];
  const printed = text.replace(clock, " ").trim();
  const imageDay = receiptCalendar(printed, now);
  const imageTime = time ? readWhen(time, now).date : null;
  const writtenDay = written && (numericDate.test(caption) || namedDate.test(caption) || relative.test(caption)) ?
    written : null;
  const writtenTime = written && clock.test(caption) ? written : null;
  // Solo si no hay ninguna fecha se propone el día del envío, con aviso. Una fecha dudosa se rechaza.
  const missing = !writtenDay && !/[a-z0-9]/.test(printed);
  const day = writtenDay ?? imageDay ?? (missing ? now : null);
  if (!day || (time && !imageTime && !writtenTime)) return null;

  // Una fecha escrita sin hora respeta el reloj visible y viceversa.
  const localDay = (date: Date) => new Date(date.getTime() - limaOffset);
  const result = localDay(day);
  const hm = localDay(writtenTime ?? imageTime ?? now);
  result.setUTCHours(hm.getUTCHours(), hm.getUTCMinutes(), 0, 0);
  // La hora visible aún no llega hoy, así que la operación fue otro día.
  if (missing && result > localDay(now)) return null;
  return {
    missing,
    iso: new Date(result.getTime() + limaOffset).toISOString(),
    differentDay: writtenDay && imageDay &&
      localDay(writtenDay).toISOString().slice(0, 10) !== localDay(imageDay).toISOString().slice(0, 10),
  };
}

export function mergeReceipt(caption: string, receipt: {
  fecha?: string | null; monto: number; descripcion: string; comercio?: string;
  metodoPago?: string | null; moneda?: string | null;
}, now = new Date()) {
  const input = readInput(caption, now);
  const receiptTime = receiptTimestamp(receipt.fecha || "", caption, input.date, now);
  const method = normalize(caption).match(/\b(efectivo|bolsillo|yape|plin|transferencia|tarjeta)\b/)?.[1];
  const conflicts: string[] = [];
  if (input.amount && input.amount !== receipt.monto) {
    conflicts.push("La imagen indica " + receipt.monto.toFixed(2) + ".");
  }
  const payment = method === "bolsillo" ? "efectivo" : method;
  if (payment && receipt.metodoPago && payment !== normalize(receipt.metodoPago)) {
    conflicts.push("La imagen sugiere " + receipt.metodoPago + ".");
  }
  if (receiptTime?.missing) conflicts.push(missingDateNotice);
  if (receiptTime?.differentDay) conflicts.push("La fecha escrita difiere de la imagen.");
  // readInput ya retiró el verbo y el importe. Una forma de pago sola no sustituye al concepto.
  const paymentPhrase = new RegExp(
    "\\b(?:(?:pago|pagado|abono)\\s+)?(?:(?:con|en|del|por|v[ií]a)\\s+)?" +
      "(?:efectivo|bolsillo|yape|plin|transferencia|tarjeta(?:\\s+(?:de\\s+)?(?:cr[eé]dito|d[eé]bito))?)\\b", "ig"
  );
  const comment = input.description.replace(paymentPhrase, " ")
    .replace(/\s+/g, " ").replace(/\s+([,;:])/g, "$1")
    .replace(/^[\s,;:.-]+|[\s,;:.-]+$/g, "").trim();
  const description = comment || receipt.descripcion?.trim() || receipt.comercio?.trim() || "Gasto por imagen";
  return {
    invalid: input.invalid || !receiptTime, invalidDate: !receiptTime, description, comment,
    classificationText: comment || [description, receipt.comercio].filter(Boolean).join(" "),
    amount: input.amount || receipt.monto, payment: payment || receipt.metodoPago || undefined,
    date: receiptTime?.iso, missingDate: !!receiptTime?.missing, conflict: conflicts.join(" "),
    currency: /usd|d[oó]lar|\$/i.test(caption) ? "USD" :
      /\b(?:soles?|pen)\b|s\//i.test(caption) ? "PEN" : receipt.moneda || undefined,
  };
}

export type Movement = {
  type: "withdrawal" | "deposit_cash" | "income";
  destination: "bank" | "cash";
  amount: number;
  description: string;
  date: string;
};
export function movementIntent(input: string) {
  const s = normalize(input);
  if (/^(?:retiro|retirar|retira|retire|saque|sacar)\b/.test(s)) return "withdrawal";
  if (/^(?:deposito|depositar|deposite|deposita|pasar del bolsillo)\b/.test(s)) return "deposit_cash";
  const income = /^(?:abon[oae]|abonar|me abonaron|me pagaron|ingreso|ingresar|recibi|agregar al bolsillo)\b/;
  if (income.test(s)) return "income";
  return null;
}
export function readMovement(text: string, now = new Date(), fallback?: number): Movement | null {
  const type = movementIntent(text);
  const parsed = readInput(text, now);
  const amount = parsed.amount || fallback || 0;
  if (!type || parsed.invalid || !Number.isFinite(amount) || amount <= 0 ||
      !Number.isSafeInteger(Math.round(amount * 100))) return null;
  const cash = /\b(?:bolsillo|efectivo|cash)\b/.test(normalize(text));
  const destination = type === "withdrawal" || (type === "income" && cash) ? "cash" : "bank";
  return { type, destination, amount: Math.round(amount * 100) / 100,
    description: parsed.description.slice(0, 200), date: (parsed.date || now).toISOString() };
}

export const movementHelp = "En *Gastos* puedes escribir:\n" +
  "• *retirar 50* · banco → bolsillo\n• *depositar 20* · bolsillo → banco\n" +
  "• *abonar 100 sueldo* · ingreso al banco\n• *abonar 15 al bolsillo* · ingreso en efectivo\n\n" +
  "Revisa la cuenta y confirma. Esto solo actualiza tus registros en Gastos. No mueve dinero en tu banco.";

export function movementLabel(m: Movement) {
  if (m.type === "withdrawal") return "Retiro · banco → bolsillo";
  if (m.type === "deposit_cash") return "Depósito · bolsillo → banco";
  return m.destination === "cash" ? "Abono al bolsillo" : "Abono al banco";
}

export function splitBalances(bank: number, cash: number, move: Movement) {
  const cents = Math.round(move.amount * 100);
  let b = Math.round(bank * 100);
  let c = Math.round(cash * 100);
  if (![b, c, cents].every(Number.isSafeInteger) || cents <= 0) return null;
  if (move.type === "withdrawal") {
    if (b < cents) return null;
    b -= cents;
    c += cents;
  } else if (move.type === "deposit_cash") {
    if (c < cents) return null;
    c -= cents;
    b += cents;
  } else if (move.destination === "cash") c += cents;
  else b += cents;
  if (![b, c].every(Number.isSafeInteger)) return null;
  return { bankBalance: b / 100, cashBalance: c / 100 };
}
