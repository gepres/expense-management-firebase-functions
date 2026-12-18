/**
 * Barrido periódico de débitos pendientes (GIYC-2).
 *
 * El bot guarda cada gasto con `balanceApplied: false` y pide a la API que lo
 * descuente con `triggerBalanceProjection` (fire-and-forget, 3 s). Si esa
 * llamada falla, el gasto queda pendiente. Antes lo recogía el cron de GitHub
 * Actions (`cron-external-balance.yml` del backend), desactivado por
 * inactividad desde agosto de 2026. Este barrido lo reemplaza: corre con
 * Cloud Scheduler (vía `onSchedule`), mira si hay pendientes y solo entonces
 * llama a la API.
 *
 * La API sigue siendo la única que escribe el débito (transacción idempotente
 * en `ExternalBalanceCron.aplicarUno`). Aquí no se modifica ningún saldo.
 */

import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";

/** Un pendiente que sigue sin aplicarse tras este tiempo se reporta como atascado. */
export const STUCK_AFTER_MS = 15 * 60_000;
/** Mismo tope que el lote de la API (`BATCH_LIMIT`). */
const PENDING_LIMIT = 200;
const PROJECTION_TIMEOUT_MS = 60_000;

export interface PendingSnapshot {
  count: number;
  oldestCreatedMs: number | null;
  errors: number;
}

export interface SweepDeps {
  readPending(): Promise<PendingSnapshot>;
  /** Devuelve el estado HTTP de la API. Lanza si no hay respuesta. */
  runProjection(): Promise<number>;
  now(): number;
}

export type SweepResult =
  | { outcome: "idle"; errors: number }
  | { outcome: "applied"; before: number; after: number; status: number; errors: number }
  | { outcome: "stuck"; before: number; after: number; oldestAgeMs: number; status: number; errors: number }
  | { outcome: "failed"; before: number; status: number | null; reason: string; errors: number };

export async function sweepPendingBalances(deps: SweepDeps): Promise<SweepResult> {
  const before = await deps.readPending();
  if (before.count === 0) return { outcome: "idle", errors: before.errors };

  let status: number;
  try {
    status = await deps.runProjection();
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { outcome: "failed", before: before.count, status: null, reason, errors: before.errors };
  }
  if (status < 200 || status >= 300) {
    return { outcome: "failed", before: before.count, status, reason: "HTTP " + status, errors: before.errors };
  }

  const after = await deps.readPending();
  const oldestAgeMs = after.oldestCreatedMs === null ? 0 : deps.now() - after.oldestCreatedMs;
  if (after.count > 0 && oldestAgeMs >= STUCK_AFTER_MS) {
    return { outcome: "stuck", before: before.count, after: after.count, oldestAgeMs, status, errors: after.errors };
  }
  return { outcome: "applied", before: before.count, after: after.count, status, errors: after.errors };
}

/**
 * Lee los gastos con débito pendiente y cuenta los que quedaron con error.
 * @param {Firestore} db Firestore del proyecto.
 * @return {Function} Lector de pendientes para `sweepPendingBalances`.
 */
export function firestorePending(db: Firestore): () => Promise<PendingSnapshot> {
  return async () => {
    const expenses = db.collection("expenses");
    // Igualdad por un solo campo: índice automático, sin índice compuesto.
    const [pending, errors] = await Promise.all([
      expenses.where("balanceApplied", "==", false).limit(PENDING_LIMIT).get(),
      expenses.where("balanceApplied", "==", "error").count().get(),
    ]);
    let oldest: number | null = null;
    for (const doc of pending.docs) {
      const created = doc.get("createdAt");
      const ms = created instanceof Timestamp ? created.toMillis() : null;
      if (ms !== null && (oldest === null || ms < oldest)) oldest = ms;
    }
    return { count: pending.size, oldestCreatedMs: oldest, errors: errors.data().count };
  };
}

/**
 * Llama al proyector de la API y espera la respuesta.
 * @param {string} baseUrl URL base de la API (`BACKEND_BASE_URL`).
 * @param {string} secret `CRON_SECRET` compartido con la API.
 * @return {Function} Llamada que devuelve el estado HTTP.
 */
export function httpProjection(baseUrl: string, secret: string): () => Promise<number> {
  const url = `${baseUrl.replace(/\/+$/, "")}/expenses/cron/balance-run`;
  return async () => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Authorization": `Bearer ${secret}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(PROJECTION_TIMEOUT_MS),
    });
    return res.status;
  };
}
