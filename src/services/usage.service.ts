import { priceUsage, runModel, routingDoc, type RouteKey, UsageMeasure } from "@gastos/expense-ai";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

/**
 * Registro de consumo IA (Fase 1) — gemelo del UsageService del backend.
 * Mismo esquema Firestore que el backend (top-level → write bloqueado al
 * cliente por rules; el panel admin lo agrega indistinto):
 *  - aiUsageEvents/{id}               (auditoría, 1 por llamada)
 *  - aiUsageMonthly/{uid}_{YYYY-MM}   (rollup usuario, scope "user")
 *  - aiUsageAppMonthly/{YYYY-MM}      (rollup app)
 * `repo: "functions"`. Best-effort: nunca lanza (no rompe el bot).
 */

export type UsageScope = "app" | "user";
export type UsageProvider = "anthropic" | "openai";

export interface UsageContext {
  userId?: string | null;
  scope: UsageScope;
  feature: string;
}

export interface RecordUsageParams extends UsageContext, UsageMeasure {
  routing?: import("@gastos/expense-ai").RouteInfo;
  status?: "ok" | "error";
  meta?: Record<string, unknown>;
}

function monthKey(d: Date = new Date()): string {
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${d.getUTCFullYear()}-${m}`;
}

export function estimateCostUsd(p: RecordUsageParams): number {
  return priceUsage(p, process.env).cost;
}

export async function run<T>(key:RouteKey, request:(model:string)=>Promise<T>) {
  return runModel(key, async ()=>{
    try {
      return (await getFirestore().doc(routingDoc).get()).data();
    } catch {
      logger.warn("Configuración IA no disponible. Usando catálogo predeterminado."); return undefined;
    }
  }, request);
}
export async function recordUsage(p: RecordUsageParams): Promise<void> {
  try {
    const db = getFirestore();
    const now = Timestamp.now();
    const mes = monthKey(now.toDate());
    const totalTokens = (p.inputTokens ?? 0) + (p.outputTokens ?? 0);
    const { cost: estimatedCostUsd, basis } = priceUsage(p, process.env);
    const nonQuotaTokens =
      p.provider === "openai" ? totalTokens : (p.cachedTokens ?? 0) + (p.cacheWriteTokens ?? 0);
    const scope = p.scope === "user" && p.userId ? "user" : "app";

    const event = {
      userId: p.userId ?? null,
      scope,
      priceVersion: 2,
      routing: p.routing ?? null,
      priceBasis: basis,
      cachedTokens: p.cachedTokens ?? 0,
      cacheWriteTokens: p.cacheWriteTokens ?? 0,
      cacheWriteHourTokens: p.cacheWriteHourTokens ?? 0,
      audioInputTokens: p.audioInputTokens ?? null,
      imageInputTokens: p.imageInputTokens ?? null,
      estimatedUnits: p.estimatedUnits ?? false,
      feature: p.feature,
      provider: p.provider,
      model: p.model,
      inputTokens: p.inputTokens ?? 0,
      outputTokens: p.outputTokens ?? 0,
      totalTokens,
      units: p.units ?? null,
      unitType: p.unitType ?? null,
      estimatedCostUsd,
      status: p.status ?? "ok",
      repo: "functions" as const,
      mes,
      meta: p.meta ?? null,
      createdAt: now,
    };

    const inc = (n: number) => FieldValue.increment(n);
    const rollup = {
      mes,
      totalTokens: inc(totalTokens),
      nonQuotaTokens: inc(nonQuotaTokens),
      unpricedCalls: inc(basis === "unknown" ? 1 : 0),
      approximateCalls: inc(basis === "estimated_seconds" || basis === "image" ? 1 : 0),
      byModel: { [p.model]: { tokens: inc(totalTokens), costUsd: inc(estimatedCostUsd), calls: inc(1) } },
      inputTokens: inc(p.inputTokens ?? 0),
      outputTokens: inc(p.outputTokens ?? 0),
      estimatedCostUsd: inc(estimatedCostUsd),
      calls: inc(1),
      byFeature: {
        [p.feature]: {
          ...(p.routing ? {
            latencyMs: inc(p.routing.latencyMs),
            timedCalls: inc(1),
            backupCalls: inc(p.routing.backupUsed ? 1 : 0),
          } : {}),
          tokens: inc(totalTokens),
          calls: inc(1),
          costUsd: inc(estimatedCostUsd),
        },
      },
      byProvider: {
        [p.provider]: {
          tokens: inc(totalTokens),
          calls: inc(1),
          costUsd: inc(estimatedCostUsd),
        },
      },
      updatedAt: now,
    };

    // En el mes de transición, separar las nuevas llamadas de la serie histórica.
    const monthly = mes === "2026-12" ? { ...rollup, usageV2: rollup } : rollup;
    const batch = db.batch();
    batch.create(db.collection("aiUsageEvents").doc(), event);
    if (scope === "user" && p.userId) {
      batch.set(
        db.collection("aiUsageMonthly").doc(p.userId + "_" + mes),
        { userId: p.userId, scope, ...monthly },
        { merge: true },
      );
    } else {
      batch.set(db.collection("aiUsageAppMonthly").doc(mes), monthly, { merge: true });
    }
    await batch.commit();
  } catch (err) {
    logger.error("No se pudo registrar el consumo IA (ignorado, best-effort)", err);
  }
}
