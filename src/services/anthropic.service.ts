import { messageUsage, type RouteInfo } from "@gastos/expense-ai";
import Anthropic from "@anthropic-ai/sdk";
import {
  buildReceiptExtractionPrompt,
  buildVoiceExpensePrompt,
  parseReceipt,
  parseVoice,
  isExtractionError,
} from "@gastos/expense-ai";
import { AnthropicResponse, ExpenseData, ReceiptExtractionResult } from "../types";
import { answerText, claudeOptions } from "../config/models";
import { run, recordUsage, UsageContext } from "./usage.service";
import { errorLogFields, isTransientError, isLowBalanceError } from "../utils/retry";
import * as logger from "firebase-functions/logger";

export { answerText };

// Fecha de hoy (Perú) para el contexto de fechas relativas del prompt.
function todayLimaISO(): string {
  return new Date().toLocaleDateString("en-CA", {
    timeZone: "America/Lima",
  });
}

function track(
  routing: RouteInfo,
  usage: Anthropic.Message["usage"],
  usageCtx: Partial<UsageContext> | undefined,
  feature: string
): Promise<void> {
  return recordUsage({
    provider: "anthropic", model: routing.model, routing,
    ...messageUsage(usage),
    userId: usageCtx?.userId ?? null,
    scope: usageCtx?.scope ?? "user",
    feature: usageCtx?.feature ?? feature,
  });
}

// Cliente SDK compartido por instancia (rec. #5 docs/AUDIT.md). Lazy: la
// API key (secret) recién está en env en runtime.
let sharedAnthropic: Anthropic | null = null;
function getAnthropicClient(): Anthropic {
  if (sharedAnthropic) return sharedAnthropic;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("Anthropic API key not configured");
  }
  sharedAnthropic = new Anthropic({ apiKey, maxRetries: 0 });
  return sharedAnthropic;
}

export class AnthropicService {
  private client: Anthropic;

  constructor() {
    this.client = getAnthropicClient();
  }

  private send(
    key: "wa_vision" | "wa_primary" | "wa_helper",
    params: Omit<Anthropic.MessageCreateParamsNonStreaming, "model">
  ) {
    return run(key, (model) => this.client.messages.create({ ...params, ...claudeOptions(model) }));
  }

  async extractReceiptData(
    base64Image: string,
    mimeType: string,
    usageCtx?: Partial<UsageContext>
  ): Promise<ReceiptExtractionResult | null> {
    try {
      // Prompt + parsing del paquete compartido @gastos/expense-ai
      // (single source of truth, mismo que gastos-backend web).
      // La hora de recepción está en la cola. Resolver allí el año de «Mar 22 Dic» y fechas similares.
      const options = { literalDate: true };
      const { value: response, info } = await this.send("wa_vision", {
        // Comprobante (vision) → tier "vision" (aislado de "primary" para
        // poder bajar SOLO el OCR a Haiku vía ANTHROPIC_MODEL_VISION).


        max_tokens: 2048,
        messages: [{
          role: "user",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
                data: base64Image,
              },
            },
            {
              type: "text",
              text: buildReceiptExtractionPrompt(options),
            },
          ],
        }],
      });

      await track(info, response.usage, usageCtx, "whatsapp_receipt_ocr");

      const content = answerText(response.content);
      if (!content) {
        throw new Error("Unexpected response type from Anthropic");
      }

      const parsed = parseReceipt(content, options);
      if (!parsed) {
        logger.error("No se pudo parsear la respuesta del comprobante");
        return null;
      }
      if (isExtractionError(parsed)) {
        logger.warn("Could not extract receipt data");
        return null;
      }

      // Canónico (ES) → ReceiptExtractionResult de este repo.
      return {
        monto: parsed.monto,
        comercio: parsed.comercio,
        descripcion: parsed.descripcion,
        fecha: parsed.hora && !/\d{1,2}:\d{2}/.test(parsed.fecha) ?
          `${parsed.fecha} ${parsed.hora}` :
          parsed.fecha,
        metodoPago: parsed.metodoPago.toLowerCase(),
        moneda: parsed.moneda,
        categoria: parsed.categoria,
        subcategoria: parsed.subcategoria,
      };
    } catch (error) {
      // Transitorio → propaga (el pipeline lo deja `pending` y reintenta).
      if (isTransientError(error)) throw error;
      // Saldo bajo → propaga: el caller responde con mensaje de admin y
      // marca el item `failed` (dispara la alerta whatsapp_queue_failed).
      if (isLowBalanceError(error)) throw error;
      logger.error("Error extracting receipt data with Anthropic", errorLogFields(error));
      return null;
    }
  }

  async parseExpenseMessage(
    message: string,
    usageCtx?: Partial<UsageContext>
  ): Promise<AnthropicResponse> {
    try {
      // Prompt + parsing del paquete compartido @gastos/expense-ai
      // (single source of truth, mismo flujo que voz/web en gastos-backend).
      const prompt = buildVoiceExpensePrompt(message, todayLimaISO());

      const { value: response, info } = await this.send("wa_primary", {
        // Parse principal de texto → tier "primary".

        max_tokens: 2048,
        messages: [{
          role: "user",
          content: prompt,
        }],
      });

      await track(info, response.usage, usageCtx, "whatsapp_expense_parse");

      const content = answerText(response.content);
      if (!content) {
        throw new Error("Unexpected response type from Anthropic");
      }

      const rawResponse = content;

      const parsed = parseVoice(content);
      if (!parsed) {
        return {
          success: false,
          error: "Respuesta incompleta de Anthropic",
          rawResponse,
        };
      }
      if (isExtractionError(parsed)) {
        return {
          success: false,
          error: parsed.error,
          rawResponse,
        };
      }

      // Canónico (ES) → ExpenseData de este repo. metodoPago/fecha los
      // refina luego finalizeAndRegisterExpense (resolvePaymentMethod /
      // parseDateFromText); acá solo se asegura el contrato no-null.
      const expenseData: ExpenseData = {
        userId: "",
        monto: parsed.monto,
        categoria: parsed.categoria,
        descripcion: parsed.descripcion,
        fecha: parsed.fecha ?? todayLimaISO(),
        ...(parsed.hora ? { horaDictada: parsed.hora } : {}),
        metodoPago: parsed.metodoPago ?? "",
        moneda: parsed.moneda,
        subcategoria: parsed.subcategoria,
        recurrente: false,
        reimbursementStatus: "pending",
        // voucherType NO se setea acá: lo resuelve inferVoucherType en
        // finalizeAndRegisterExpense (este valor se ignoraba — § A.1).
      };

      return {
        success: true,
        expenseData,
        rawResponse,
      };
    } catch (error) {
      if (isTransientError(error)) throw error;
      // Saldo bajo → propaga: ver nota en extractReceiptData.
      if (isLowBalanceError(error)) throw error;
      logger.error("Error parsing expense with Anthropic", errorLogFields(error));
      return {
        success: false,
        error: error instanceof Error ? error.message : "Error desconocido al procesar el mensaje",
      };
    }
  }

  private extractJson(responseText: string): string {
    if (responseText.includes("```json")) {
      const m = responseText.match(/```json\s*([\s\S]*?)\s*```/);
      if (m) return m[1];
    } else if (responseText.includes("```")) {
      const m = responseText.match(/```\s*([\s\S]*?)\s*```/);
      if (m) return m[1];
    }
    return responseText;
  }

  // Fallback LLM para fechas relativas que el regex no resuelve
  // (ROADMAP § B.4 / § G.1). Devuelve YYYY-MM-DD o null.
  async parseRelativeDate(
    text: string,
    referenceDateISO: string,
    usageCtx?: Partial<UsageContext>
  ): Promise<string | null> {
    try {
      const prompt =
        "Eres un parser de fechas en español (Perú). " +
        `La fecha de referencia (hoy) es ${referenceDateISO}.\n` +
        `Texto: "${text}"\n\n` +
        "Si el texto menciona una fecha relativa o explícita para el " +
        "gasto (ej. \"hace una semana\", \"el lunes pasado\", " +
        "\"el viernes\", \"antes de ayer\"), responde SOLO con JSON " +
        "{\"fecha\": \"YYYY-MM-DD\"}. Si no hay ninguna referencia " +
        "temporal, responde {\"fecha\": null}. SOLO el JSON.";

      // Helper acotado (fallback de regex, devuelve un valor de lista) →
      // Clasificación auxiliar con esfuerzo bajo.
      const { value: response, info } = await this.send("wa_helper",
        { max_tokens: 512, messages: [{ role: "user", content: prompt }] });

      await track(info, response.usage, usageCtx, "whatsapp_date_parse");

      const content = answerText(response.content);
      if (!content) return null;
      const parsed = JSON.parse(this.extractJson(content));
      if (!parsed.fecha || typeof parsed.fecha !== "string") return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(parsed.fecha)) return null;
      return parsed.fecha;
    } catch (error) {
      logger.error("Error parsing relative date with LLM", errorLogFields(error));
      return null;
    }
  }

  // Clasifica una descripción contra las categorías del usuario
  // (ROADMAP § A.1 opción C). Solo se invoca como fallback (taxonomía
  // exacta + historial fallaron). Devuelve un candidato EXACTO de la
  // lista o null si ninguno corresponde con confianza.
  async classifyAgainstTaxonomy(
    description: string,
    candidates: string[],
    usageCtx?: Partial<UsageContext>
  ): Promise<string | null> {
    if (candidates.length === 0) return null;
    try {
      const prompt =
        "Clasifica el gasto en UNA de las categorías del usuario.\n" +
        `Descripción: "${description}"\n` +
        `Categorías: ${JSON.stringify(candidates)}\n\n` +
        "Responde SOLO con JSON {\"categoria\": \"<categoría EXACTA de " +
        "la lista>\"} o {\"categoria\": null} si ninguna corresponde con " +
        "confianza razonable. SOLO el JSON.";

      // Helper acotado → tier "helper".
      const { value: response, info } = await this.send("wa_helper",
        { max_tokens: 512, messages: [{ role: "user", content: prompt }] });

      await track(info, response.usage, usageCtx, "whatsapp_category_classify");

      const content = answerText(response.content);
      if (!content) return null;
      const parsed = JSON.parse(this.extractJson(content));
      if (!parsed.categoria || typeof parsed.categoria !== "string") {
        return null;
      }
      return candidates.includes(parsed.categoria) ? parsed.categoria : null;
    } catch (error) {
      logger.error("Error classifying against taxonomy", errorLogFields(error));
      return null;
    }
  }

  // Desambigua un método de pago contra los conocidos del usuario
  // (ROADMAP § G.1). Devuelve un candidato exacto de la lista o null.
  async disambiguatePaymentMethod(
    hint: string,
    candidates: string[],
    usageCtx?: Partial<UsageContext>
  ): Promise<string | null> {
    if (candidates.length === 0) return null;
    try {
      const prompt =
        "Mapea el método de pago mencionado al candidato más probable.\n" +
        `Mencionado: "${hint}"\n` +
        `Candidatos: ${JSON.stringify(candidates)}\n\n` +
        "Responde SOLO con JSON {\"match\": \"<candidato exacto de la " +
        "lista>\"} o {\"match\": null} si ninguno corresponde con " +
        "confianza. SOLO el JSON.";

      // Helper acotado → tier "helper".
      const { value: response, info } = await this.send("wa_helper",
        { max_tokens: 512, messages: [{ role: "user", content: prompt }] });

      await track(
        info,
        response.usage,
        usageCtx,
        "whatsapp_payment_disambiguation"
      );

      const content = answerText(response.content);
      if (!content) return null;
      const parsed = JSON.parse(this.extractJson(content));
      if (!parsed.match || typeof parsed.match !== "string") return null;
      return candidates.includes(parsed.match) ? parsed.match : null;
    } catch (error) {
      logger.error("Error disambiguating payment method", errorLogFields(error));
      return null;
    }
  }
}
