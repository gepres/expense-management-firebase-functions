import { getFirestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { hasPlan } from "./plan";

// Pre-chequeo de cuota IA del bot (Fase 2). Solo lectura; el cálculo es
// gemelo del QuotaService del backend (mismos docs, mismo mes UTC, mismas
// envs AI_QUOTA_*). El bot no genera imágenes → solo límite de tokens.
// admin = ilimitado.

export interface QuotaCheck {
  blocked: boolean;
  /** Fecha de reinicio para mostrar al usuario (DD/MM/YYYY). */
  resetAt: string;
  used: number;
  limit: number;
}

function monthKey(d: Date = new Date()): string {
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${d.getUTCFullYear()}-${m}`;
}

function resetDisplay(d: Date = new Date()): string {
  const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
  const dd = String(next.getUTCDate()).padStart(2, "0");
  const mm = String(next.getUTCMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${next.getUTCFullYear()}`;
}

type Fields = FirebaseFirestore.DocumentData | undefined;

// Número finito y no negativo. Si no, el siguiente valor.
function numOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// El mismo límite que calcula la API: lo guardado en el panel (`appConfig/aiQuota`), o las
// variables de entorno, más los tokens extra del mes (`aiQuotaAdjust/{uid}_{mes}`).
export function tokenLimit(user: Fields, config: Fields, adjust: Fields): number {
  const role = user && hasPlan(user) ? user.role : "standard";
  if (role === "admin") return Infinity;
  const env = process.env;
  const base = role === "pro" ? numOr(config?.proTokens, Number(env.AI_QUOTA_PRO_TOKENS ?? 2000000)) :
    role === "promocional" ?
      numOr(config?.promocionalTokens, Number(env.AI_QUOTA_PROMOCIONAL_TOKENS ?? 80000)) :
      numOr(config?.standardTokens, Number(env.AI_QUOTA_STANDARD_TOKENS ?? 100000));
  return base + numOr(adjust?.bonusTokens, 0);
}

// Best-effort: si algo falla (lectura de rol/rollup), NO bloquea (deja
// pasar). El backend es el guard duro; acá solo evitamos gasto extra y
// damos feedback temprano por WhatsApp.
export async function checkQuota(userId: string): Promise<QuotaCheck> {
  const resetAt = resetDisplay();
  try {
    const db = getFirestore();

    const month = `${userId}_${monthKey()}`;
    const [user, config, adjust, usage] = (await db.getAll(
      db.collection("users").doc(userId),
      db.collection("appConfig").doc("aiQuota"),
      db.collection("aiQuotaAdjust").doc(month),
      db.collection("aiUsageMonthly").doc(month),
    )).map((snap) => snap.data());

    const limit = tokenLimit(user, config, adjust);
    const used = Math.max(0, (Number(usage?.totalTokens) || 0) - (Number(usage?.nonQuotaTokens) || 0));

    return { blocked: used >= limit, resetAt, used, limit };
  } catch (err) {
    logger.error("checkQuota falló (no se bloquea, best-effort)", err);
    return { blocked: false, resetAt, used: 0, limit: 0 };
  }
}
