import { audioUsage } from "@gastos/expense-ai";
import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import * as logger from "firebase-functions/logger";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { audioExtensionFor } from "../utils/media-types";
import { transcriptionOptions } from "../config/models";
import { recordUsage, run, UsageContext } from "./usage.service";
import { errorLogFields, isTransientError } from "../utils/retry";

// Cliente SDK compartido por instancia (rec. #5 docs/AUDIT.md). Lazy: la
// API key (secret) recién está en env en runtime.
let sharedOpenAI: OpenAI | null = null;
function getOpenAIClient(): OpenAI {
  if (sharedOpenAI) return sharedOpenAI;
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OpenAI API key not configured");
  }
  sharedOpenAI = new OpenAI({ apiKey, maxRetries: 0 });
  return sharedOpenAI;
}

export class TranscriptionService {
  private client: OpenAI;

  constructor() {
    this.client = getOpenAIClient();
  }

  async transcribeAudio(
    audioBuffer: Buffer,
    mimeType: string,
    usageCtx?: Partial<UsageContext>
  ): Promise<string | null> {
    let tempFilePath: string | null = null;

    try {
      // Create temporary file
      const extension = this.getExtensionFromMimeType(mimeType);
      tempFilePath = path.join(os.tmpdir(), `audio_${randomUUID()}.${extension}`);

      // Write buffer to temporary file
      fs.writeFileSync(tempFilePath, audioBuffer);

      logger.info("Transcribing audio file");

      // Cada reintento abre un stream nuevo para el mismo archivo.
      const tmpPath = tempFilePath;
      const { value: transcription, info } = await run("wa_transcribe", (model) =>
        this.client.audio.transcriptions.create({
          file: fs.createReadStream(tmpPath),
          ...transcriptionOptions(model),
        })
      );

      await recordUsage({
        provider: "openai", model: info.model, routing: info,
        ...audioUsage(transcription, audioBuffer.length),
        userId: usageCtx?.userId ?? null,
        scope: usageCtx?.scope ?? "user",
        feature: usageCtx?.feature ?? "whatsapp_voice_transcription",
      });

      return transcription.text.trim() || null;
    } catch (error) {
      // Transitorio → propaga (el pipeline lo deja `pending` y reintenta);
      // el `finally` igual limpia el tmpfile.
      if (isTransientError(error)) throw error;
      logger.error("Error transcribing audio", errorLogFields(error));
      return null;
    } finally {
      // Clean up temporary file
      if (tempFilePath && fs.existsSync(tempFilePath)) {
        try {
          fs.unlinkSync(tempFilePath);
        } catch (cleanupError) {
          logger.warn("Failed to cleanup temp file", errorLogFields(cleanupError));
        }
      }
    }
  }

  private getExtensionFromMimeType(mimeType: string): string {
    return audioExtensionFor(mimeType);
  }
}
