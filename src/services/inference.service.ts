// Adaptador delgado: el RANKING de clasificación vive en
// `@gastos/expense-ai` (single source of truth, compartido con
// gastos-backend). Acá solo se inyectan los accesos a Firestore
// (categorías, métodos, learning_log) y la llamada LLM acotada.
//
// La API pública (clase InferenceService + `phraseMatches`/
// `categoryIdForTerm`/`UNCLASSIFIED_CATEGORY`/`MIN_HISTORY_OVERLAP`)
// se mantiene IDÉNTICA para no tocar index.ts ni los tests.

import { getFirestore } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {
  classifyExpense,
  resolveCurrency as sharedResolveCurrency,
  inferVoucherType as sharedInferVoucherType,
} from "@gastos/expense-ai";
import type {
  ClassificationResult,
  ClassifyDeps,
  HistoryEntry,
  CurrencyResolution,
} from "@gastos/expense-ai";
import { Category, PaymentMethod, LearningLogEntry } from "../types";
import { LearningLogService } from "./learning-log.service";
import { AnthropicService } from "./anthropic.service";
import { TtlCache } from "../utils/ttl-cache";

import { categoryFrom } from "./classification-menu";
import { listedMethod } from "./payment-catalog";

// Las categorías admiten caché. Los métodos se leen al resolver cada gasto.
const categoriesCache = new TtlCache<Category[]>();

// Re-export desde el paquete: index.ts importa `categoryIdForTerm`;
// los tests importan `phraseMatches`/`categoryIdForTerm`. El centinela
// y el umbral se reexportan por compatibilidad histórica.
export {
  phraseMatches,
  categoryIdForTerm,
  UNCLASSIFIED_CATEGORY,
  MIN_HISTORY_OVERLAP,
} from "@gastos/expense-ai";
export type { ClassificationResult } from "@gastos/expense-ai";

// learning_log de functions → HistoryEntry neutro del paquete.
function toHistoryEntry(e: LearningLogEntry): HistoryEntry {
  return {
    field: e.decision.field,
    value: e.decision.value,
    correctedValue: e.userFeedback?.correctedValue ?? null,
    source: e.decision.source,
    type: e.type,
    hasFeedback: !!e.userFeedback,
    tokens: e.tokens ?? [],
    normalizedInput: e.input.normalized,
    createdAtMs: e.createdAt.toMillis(),
  };
}

export class InferenceService {
  private db: FirebaseFirestore.Firestore;
  private learningLog: LearningLogService;

  constructor() {
    this.db = getFirestore();
    this.learningLog = new LearningLogService();
  }

  // Flujo ROADMAP § B.5 + § G.3 + § A.1 (C). El orden 1→6 vive en el
  // paquete; acá solo se inyectan categorías, historial y LLM.
  async classify(
    userId: string,
    description: string,
    llmCategoryHint?: string,
    categories?: Category[]
  ): Promise<ClassificationResult> {
    const deps: ClassifyDeps = {
      getCategories: async () => categories ?? this.getCategories(userId),
      getHistory: async (normalized) => {
        const history = await this.learningLog.queryRelevant(
          userId,
          normalized,
          { limit: 20 }
        );
        return history.map(toHistoryEntry);
      },
      llmClassify: async (desc, candidates) => {
        try {
          return await new AnthropicService().classifyAgainstTaxonomy(
            desc,
            candidates,
            { userId }
          );
        } catch (error) {
          logger.error("LLM taxonomy classification failed:", error);
          return null;
        }
      },
    };
    return classifyExpense({ description, llmCategoryHint }, deps);
  }

  async getCategories(userId: string): Promise<Category[]> {
    const cached = categoriesCache.get(userId);
    if (cached) return cached;
    try {
      const snap = await this.db
        .collection("users")
        .doc(userId)
        .collection("categories")
        .get();
      const categories: Category[] = [];
      snap.forEach((doc) => {
        const category = categoryFrom(doc, userId);
        if (category) categories.push(category);
      });
      // No cachear `[]`: distingue "sin categorías" de un fallo de lectura
      // y deja que el siguiente mensaje reintente.
      if (categories.length > 0) categoriesCache.set(userId, categories);
      return categories;
    } catch (error) {
      logger.error("Error getting categories:", error);
      return [];
    }
  }

  async getPaymentMethods(userId: string): Promise<PaymentMethod[]> {
    const snap = await this.db.collection("users").doc(userId).collection("paymentMethods").get();
    return snap.docs.map((doc) => listedMethod(doc, userId)).filter((m): m is PaymentMethod => m !== null)
      .sort((a, b) => a.nombre.localeCompare(b.nombre, "es") || a.id.localeCompare(b.id));
  }

  // Moneda heredada de la cuenta activa salvo override en texto (§ B.2).
  resolveCurrency(
    description: string,
    accountMoneda: string
  ): CurrencyResolution {
    return sharedResolveCurrency(description, accountMoneda);
  }

  inferVoucherType(description: string): string {
    return sharedInferVoucherType(description);
  }
}
