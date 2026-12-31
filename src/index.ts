import "./utils/timezone"; // PRIMERO: fija TZ=America/Lima (ver módulo).
import {
  onDocumentCreated,
  onDocumentUpdated,
} from "firebase-functions/v2/firestore";
import { onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { setGlobalOptions } from "firebase-functions/v2";
import { defineSecret } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import * as admin from "firebase-admin";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import {
  WhatsAppQueueDocument,
  ExpenseData,
  UserData,
  TwilioWebhookBody,
  Account,
  LearningSource,
  BotCommand,
  QueryCommand,
  EditCommand,
} from "./types";
import { AnthropicService } from "./services/anthropic.service";
import { downloadMetaMedia, sendMetaMessage } from "./services/meta.service";
import { sendFarewell } from "./services/farewell";
import { guestTopicFor, sendGuestReply } from "./services/guest-welcome";
import { confirmMetaLink, enqueueMetaItem, verifiedMetaUser } from "./services/meta-link.service";
import { metaChallenge, metaQueueItems, validMetaSignature } from "./utils/meta-webhook";
import { TwilioService } from "./services/twilio.service";
import { ExpenseService } from "./services/expense.service";
import { UserService } from "./services/user.service";
import { hasPlan, planEnded } from "./services/plan";
import { checkQuota } from "./services/quota.service";
import {
  AccountService,
  NoCanonicalAccountError,
} from "./services/account.service";
import {
  InferenceService,
  categoryIdForTerm,
} from "./services/inference.service";
import { LearningLogService } from "./services/learning-log.service";
import { OnboardingService } from "./services/onboarding.service";
import { ChatActionService } from "./services/chat-action.service";
import { alternativeFor, labelsFor, previewExpense, receiptDescription, searchWords } from "./utils/expense-review";
import { handleGastosCommand, invalidAmount, paymentPreference, proposeMovement } from "./services/gastos-chat";
import { Reply, menuChoices } from "./utils/bot-buttons";
import { catalogPayment, methodList, unavailable } from "./services/payment-catalog";
import { localStamp, mergeReceipt, movementIntent, normalize, readInput, readWhen } from "./utils/gastos-input";
import { TranscriptionService } from "./services/transcription.service";
import { triggerBalanceProjection } from "./services/balance-projector.service";
import { firestorePending, httpProjection, sweepPendingBalances } from "./services/balance-sweep";
import {
  buildHelpMenu,
  buildHelpTopic,
  buildOnboarding,
  resolveHelpTopic,
} from "./config/help";
import { MessageParser } from "./utils/message-parser";
import { MediaDownloader } from "./utils/media-downloader";
import {
  validateTwilioRequest,
  buildQueueDocFromTwilio,
} from "./utils/twilio-webhook";
import { toCsv } from "./utils/csv";
import { errorLogFields, isTransientError, isLowBalanceError } from "./utils/retry";

admin.initializeApp();

// Config explícita (rec. #5 docs/AUDIT.md): antes todo quedaba en
// defaults de plataforma (sin gestionar). `region` = us-central1 (la
// MISMA implícita actual → no recrea funciones ni cambia la URL del
// webhook; fijarla evita un cambio accidental destructivo). `maxInstances`
// acota el fan-out de los caminos con IA para no reventar el TPM de
// Anthropic/OpenAI en picos. `concurrency` se deja en el default (HTTP 80,
// event-trigger forzado a 1) — NO bajar el webhook a 1. El webhook se
// sube aparte (ver twilioWebhook) para no estrangular la ingesta.
setGlobalOptions({
  region: "us-central1",
  memory: "512MiB",
  timeoutSeconds: 120,
  maxInstances: 20,
});

// Secrets v2 (reemplazan functions.config()). Al bindearlos a la función,
// sus valores quedan expuestos como process.env.<NAME> en runtime, que es
// lo que leen los services.
const provider = process.env.WHATSAPP_PROVIDER ?? "twilio";
const metaEnabled = provider === "meta" || provider === "both";
const twilioEnabled = provider === "twilio" || provider === "both";

// Las entradas anteriores a Cloud API son de Twilio y no tienen provider.
function acceptsQueueItem(item: WhatsAppQueueDocument): boolean {
  const channel = item.provider ?? "twilio";
  return (channel === "meta" && metaEnabled) || (channel === "twilio" && twilioEnabled);
}

const META_VERIFY_TOKEN = defineSecret("META_VERIFY_TOKEN");
const META_APP_SECRET = defineSecret("META_APP_SECRET");
const META_ACCESS_TOKEN = defineSecret("META_ACCESS_TOKEN");
const META_PHONE_NUMBER_ID = defineSecret("META_PHONE_NUMBER_ID");
const TWILIO_ACCOUNT_SID = defineSecret("TWILIO_ACCOUNT_SID");
const TWILIO_AUTH_TOKEN = defineSecret("TWILIO_AUTH_TOKEN");
const TWILIO_WHATSAPP_NUMBER = defineSecret("TWILIO_WHATSAPP_NUMBER");
const ANTHROPIC_API_KEY = defineSecret("ANTHROPIC_API_KEY");
const OPENAI_API_KEY = defineSecret("OPENAI_API_KEY");
// Secret usado por `triggerBalanceProjection` y `balanceProjectionSweep` para
// autenticar contra el endpoint del backend que dispara el proyector de saldo.
// Si falta, el disparo inmediato hace no-op y el barrido falla con error en
// los registros. Ver `services/balance-projector.service.ts` y `balance-sweep.ts`.
const CRON_SECRET = defineSecret("CRON_SECRET");
const channelSecrets = [
  ...(metaEnabled ? [META_ACCESS_TOKEN, META_PHONE_NUMBER_ID] : []),
  ...(twilioEnabled ? [TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_NUMBER] : []),
];


async function downloadAttachment(body: TwilioWebhookBody) {
  if (body.MetaMediaId) return downloadMetaMedia(body.MetaMediaId);
  if (body.MediaUrl0) return MediaDownloader.downloadTwilioMedia(body.MediaUrl0);
  return null;
}

/**
 * Main Cloud Function - Processes WhatsApp messages from queue
 * Supports text, image and audio messages
 */
export const processWhatsAppQueue = onDocumentCreated(
  {
    document: "whatsapp_queue/{queueId}",
    secrets: [
      ...channelSecrets,
      ANTHROPIC_API_KEY,
      OPENAI_API_KEY,
      CRON_SECRET,
    ],
  },
  async (event) => {
    const snap = event.data;
    if (!snap) {
      logger.warn("processWhatsAppQueue: event sin data");
      return;
    }
    await handleQueueDoc(snap, event.params.queueId);
  }
);

/**
 * Procesa un doc de `whatsapp_queue`. Lo invocan `processWhatsAppQueue`
 * (onCreate) y `reprocessPendingQueue` (scheduler, rec. #1 de docs/AUDIT.md)
 * para recuperar items que quedaron `pending` tras un fallo transitorio.
 * Su `catch` aplica la política de reintento (pending → retry, failed al
 * agotar 3); el scheduler es el que vuelve a invocarlo.
 * @param {FirebaseFirestore.DocumentSnapshot} snap Doc de la cola.
 * @param {string} queueId Id del doc (= MessageSid si vino del webhook).
 * @return {Promise<void>} resuelve al terminar.
 */
async function handleQueueDoc(
  snap: FirebaseFirestore.DocumentSnapshot,
  queueId: string
): Promise<void> {
  // El trigger se puede entregar dos veces o coincidir con el recuperador.
  const data = await admin.firestore().runTransaction(async (tx) => {
    const fresh = await tx.get(snap.ref);
    const item = fresh.data() as WhatsAppQueueDocument | undefined;
    if (item?.status !== "pending" || !acceptsQueueItem(item)) return;
    tx.update(snap.ref, { status: "processing", processedAt: Timestamp.now() });
    return item;
  });
  if (!data) return;

  const phoneNumber = MessageParser.normalizePhoneNumber(data.phoneNumber);
  const reply: Reply = data.provider === "meta" ?
    (text, choices) => sendMetaMessage(phoneNumber, text, choices) :
    (text) => new TwilioService().sendMessage(phoneNumber, text);

  logger.info(`📨 Processing queue item: ${queueId}`, {
    provider: data.provider ?? "twilio",
    hasMedia: MessageParser.hasMedia(data.webhookBody),
  });

  try {
    const message = MessageParser.sanitizeInput(data.message || "");

    // La respuesta pública se aísla de cuentas, historial, adjuntos, IA y movimientos.
    if (data.provider === "meta" && data.guestTopic) {
      const result = await sendGuestReply(data, async () =>
        (await admin.firestore().collection("whatsapp_meta_links").doc(phoneNumber).get()).exists, reply);
      if (result === "rejected") throw new Error("Meta no aceptó la respuesta de bienvenida");
      await snap.ref.update({ status: "completed", guestStatus: result, phoneNumber: FieldValue.delete() });
      return;
    }

    // Evento interno creado únicamente durante la baja desde una sesión autenticada.
    if (data.provider === "meta" && data.farewellUntilMs !== undefined) {
      const result = await sendFarewell(data, async () =>
        (await admin.firestore().collection("whatsapp_meta_links").doc(phoneNumber).get()).exists,
      (text) => sendMetaMessage(phoneNumber, text));
      if (result === "rejected") throw new Error("Meta no aceptó la despedida");
      await snap.ref.update({ status: "completed", farewellStatus: result });
      return;
    }

    // Validate user registration
    if (data.provider === "meta" && data.linkHash) {
      const linked = await confirmMetaLink(admin.firestore(), phoneNumber, data.linkHash, data.inboundMs);
      if (linked) {
        await new OnboardingService().tryClaimFirstContact(data.metaUserId!);
        await reply(buildOnboarding(undefined, true), menuChoices);
      } else {
        await reply("No pude confirmar el vínculo. Comprueba tu número y genera otro código en Gastos.");
      }
      await snap.ref.update({ status: "completed" });
      return;
    }
    const user = data.provider === "meta" ?
      await verifiedMetaUser(admin.firestore(), phoneNumber, data.metaUserId) :
      await new UserService().findByWhatsAppPhone(phoneNumber);
    if (!user && data.provider === "meta") {
      // El número se desvinculó o cambió de dueño mientras estaba en la cola.
      await snap.ref.update({ status: "completed" });
      return;
    }

    if (!user) {
      logger.warn("User not registered");
      await reply(
        "❌ No estás registrado en la plataforma.\n\n" +
        "Por favor vincula tu número de WhatsApp desde tu perfil en la aplicación."
      );
      await snap.ref.update({ status: "completed" });
      return;
    }

    logger.info("User found");

    // Se comprueba en cada mensaje. El plan puede terminar después de vincular el número.
    if (!hasPlan(user)) {
      logger.info("Plan inactive");
      await reply(planEnded());
      await snap.ref.update({ status: "completed", error: "plan inactive" });
      return;
    }

    const hasMedia = MessageParser.hasMedia(data.webhookBody);
    if (!hasMedia) {
      const help = MessageParser.parseHelpCommand(message);
      // Un botón público antiguo debe abrir el menú habitual si ya se vinculó el número.
      const greeting = (data.provider === "meta" && !help && !!guestTopicFor(message)) ||
        MessageParser.isCommandMessage(message).command === "inicio" ||
        /^(?:hola[!¡.]*|gepres design|apps|servicios|gastos de gepres)$/.test(normalize(message));
      if (help || greeting) {
        const answered = await new ChatActionService(user.id, data).handleResponse(message, reply);
        if (answered && greeting) {
          // «Servicios» también es una categoría. Si había un menú abierto, ya se respondió.
          await snap.ref.update({ status: "completed" });
          return;
        }
        const topic = help && resolveHelpTopic(help.rest);
        if (greeting) {
          await reply(buildOnboarding(user.name), menuChoices);
        } else if (topic) {
          await reply(buildHelpTopic(topic));
        } else {
          await reply(buildHelpMenu(), [
            { id: "gd_wallet", title: "Mi bolsillo" },
            { id: "gd_summary", title: "Resumen de hoy" },
            { id: "gd_feedback", title: "Proponer mejora" },
          ]);
        }
        await snap.ref.update({ status: "completed" });
        return;
      }
    }

    // Resolve active account (session override → primary → first).
    // Sin cuenta canónica el bot no puede registrar: en vez de
    // reintentar 3× y fallar con un genérico, guiamos al usuario.
    const accountService = new AccountService();
    let account: Account;
    try {
      account = await accountService.resolveActiveAccount(user.id);
    } catch (accErr) {
      if (accErr instanceof NoCanonicalAccountError) {
        if (!hasMedia && await handleGastosCommand(user, null, reply, data, message)) {
          await snap.ref.update({ status: "completed" });
          return;
        }
        const webapp = process.env.WEBAPP_URL;
        await reply(
          "👋 Casi listo. Aún no tienes una *cuenta* creada, " +
          "así que todavía no puedo registrar tus gastos.\n\n" +
          "Crea tu cuenta desde la app (sección *Cuentas*)" +
          (webapp ? `:\n${webapp}` : ".") +
          "\n\nLuego reenvíame tu mensaje y lo registro. 💸"
        );
        await snap.ref.update({
          status: "completed",
          error: "no canonical account",
        });
        return;
      }
      throw accErr;
    }
    logger.info("Active account resolved");

    // Un adjunto nunca confirma una acción anterior.

    if (hasMedia) {
      await new ChatActionService(user.id, data).handleResponse("", reply);
      const mediaContentType = data.webhookBody.MediaContentType0 || "";

      // Check if it's an audio file
      if (MediaDownloader.isValidAudioType(mediaContentType)) {
        await processAudioMessage(user, account, reply, data.webhookBody, snap);
      } else {
        // Process as image
        await processImageMessage(user, account, reply, data.webhookBody, snap);
      }
    } else if (message) {
      await processTextMessage(user, account, reply, message, snap);
    } else {
      logger.warn("Message with no text and no media");
      await snap.ref.update({
        status: "completed",
        error: "No content to process",
      });
    }
  } catch (error) {
    logger.error(`Error processing queue item ${queueId}`, errorLogFields(error));

    const retryCount = data.retryCount || 0;

    if (retryCount < 3) {
      await snap.ref.update({
        status: "pending",
        retryCount: retryCount + 1,
        error: error instanceof Error ? error.message : "Unknown error",
      });
    } else {
      await snap.ref.update({
        status: "failed",
        ...(data.guestTopic ? { phoneNumber: FieldValue.delete() } : {}),
        error: error instanceof Error ? error.message : "Unknown error",
      });

      if (data.farewellUntilMs !== undefined || data.guestTopic) return;
      try {
        await reply(
          "❌ Error al procesar tu mensaje después de varios intentos. Por favor intenta de nuevo más tarde."
        );
      } catch (sendError) {
        logger.error("Error sending failure notification", errorLogFields(sendError));
      }
    }
  }
}

// Fase 2: pre-chequeo de cuota IA antes de un camino que consume IA
// (imagen/audio/parse de texto por LLM). Si excede, responde por WhatsApp
// con la fecha de reinicio, cierra el item (sin retry) y devuelve true.
// Los comandos sin IA (saldo/ayuda/regex) NO pasan por acá → siguen.
async function aiQuotaBlocked(
  userId: string,
  reply: Reply,
  snap: FirebaseFirestore.DocumentSnapshot
): Promise<boolean> {
  const q = await checkQuota(userId);
  if (!q.blocked) return false;
  await reply(
    "🚫 Alcanzaste tu *límite mensual de IA*.\n\n" +
    `Se reinicia el *${q.resetAt}*. Mientras tanto, los comandos sin IA ` +
    "(*saldo*, *ayuda*, *resumen*) siguen funcionando."
  );
  await snap.ref.update({
    status: "completed",
    error: "ai quota exceeded",
  });
  return true;
}

// Saldo agotado en Anthropic (400 "credit balance is too low"). Marca el
// item `failed` a propósito → dispara `whatsapp_queue_failed` para que el
// admin reciba la alerta (no es error del usuario, sino del proveedor).
async function handleLowBalance(
  reply: Reply,
  snap: FirebaseFirestore.DocumentSnapshot,
  error: unknown
): Promise<void> {
  logger.error("Anthropic low balance", errorLogFields(error));
  await reply(
    "⚠️ El servicio de IA está temporalmente sin saldo, contacta al admin."
  );
  await snap.ref.update({
    status: "failed",
    error: "anthropic low balance",
  });
}

/**
 * Process image messages (receipts, Yape/Plin screenshots)
 * @param {UserData} user - User data
 * @param {Account} account - Active account
 * @param {Reply} reply - Responde por el canal de entrada
 * @param {TwilioWebhookBody} webhookBody - Twilio webhook body
 * @param {FirebaseFirestore.DocumentSnapshot} snap - Firestore document snapshot
 */
async function processImageMessage(
  user: UserData,
  account: Account,
  reply: Reply,
  webhookBody: TwilioWebhookBody,
  snap: FirebaseFirestore.DocumentSnapshot
): Promise<void> {
  try {
    if (await aiQuotaBlocked(user.id, reply, snap)) return;
    await reply("⏳ Procesando imagen...");

    const mediaResult = await downloadAttachment(webhookBody);

    if (!mediaResult) {
      await reply(
        "❌ No pude descargar la imagen. Por favor intenta de nuevo."
      );
      await snap.ref.update({ status: "completed", error: "Failed to download media" });
      return;
    }

    if (!MediaDownloader.isValidImageType(mediaResult.mimeType)) {
      await reply(
        "❌ Formato de imagen no soportado. Por favor envía una imagen en formato JPG, PNG o WebP."
      );
      await snap.ref.update({ status: "completed", error: "Invalid image type" });
      return;
    }

    // Extract receipt data using Anthropic Vision
    logger.info("🤖 Extracting receipt data with Anthropic Vision...");
    const anthropicService = new AnthropicService();
    const extractionResult = await anthropicService.extractReceiptData(
      mediaResult.base64,
      mediaResult.mimeType,
      { userId: user.id }
    );

    if (!extractionResult) {
      await reply(
        "❌ No pude extraer información de la imagen. Asegúrate de enviar un comprobante o captura de pago clara."
      );
      await snap.ref.update({ status: "completed", error: "No data extracted from image" });
      return;
    }

    logger.info("Receipt extraction successful");

    const item = snap.data() as WhatsAppQueueDocument;
    const caption = MessageParser.sanitizeInput(webhookBody.Body ?? "");
    const merged = mergeReceipt(caption, extractionResult, item.createdAt.toDate());
    if (merged.invalid) {
      await reply(merged.invalidDate ?
        "No pude confirmar la fecha del comprobante. Reenvía la foto con la fecha y, si quieres, la hora. " +
        "Ejemplo: *taxi el 15/04/2026 a las 8:10 pm*. No guardé ningún movimiento." :
        invalidAmount);
      await snap.ref.update({ status: "completed", error: merged.invalidDate ?
        "ambiguous receipt date" : "ambiguous caption" });
      return;
    }
    if (movementIntent(caption)) {
      await proposeMovement(user, account, reply, item, caption, {
        amount: extractionResult.monto, currency: extractionResult.moneda || undefined, date: merged.date,
        missingDate: merged.missingDate,
      });
      await snap.ref.update({ status: "completed" });
      return;
    }
    await finalizeAndRegisterExpense({
      user, account, reply, snap, channel: "image",
      rawText: [caption, merged.description, extractionResult.comercio].filter(Boolean).join(" "),
      description: merged.description, amount: merged.amount,
      successTitle: "Gasto por imagen", warning: merged.conflict,
      explicitCurrency: merged.currency, paymentHint: merged.payment,
      classificationText: merged.classificationText,
      categoryHint: merged.comment ? undefined : extractionResult.categoria || undefined,
      fechaExplicitISO: merged.date,
      comercio: extractionResult.comercio,
    });
  } catch (error) {
    // Transitorio (429/5xx/red) → propaga: handleQueueDoc lo deja `pending`
    // y reprocessPendingQueue lo reintenta (no quemar el intento como failed).
    if (isTransientError(error)) throw error;
    if (isLowBalanceError(error)) {
      await handleLowBalance(reply, snap, error);
      return;
    }
    logger.error("Error processing image message", errorLogFields(error));
    await reply(
      "❌ Error al procesar la imagen. Por favor intenta de nuevo."
    );
    await snap.ref.update({
      status: "failed",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
}

/**
 * Process audio messages (voice notes with expense information)
 * @param {UserData} user - User data
 * @param {Account} account - Active account
 * @param {Reply} reply - Responde por el canal de entrada
 * @param {TwilioWebhookBody} webhookBody - Twilio webhook body
 * @param {FirebaseFirestore.DocumentSnapshot} snap - Firestore document snapshot
 */
async function processAudioMessage(
  user: UserData,
  account: Account,
  reply: Reply,
  webhookBody: TwilioWebhookBody,
  snap: FirebaseFirestore.DocumentSnapshot
): Promise<void> {
  try {
    if (await aiQuotaBlocked(user.id, reply, snap)) return;
    await reply("🎤 Procesando audio...");

    const mediaResult = await downloadAttachment(webhookBody);

    if (!mediaResult) {
      await reply(
        "❌ No pude descargar el audio. Por favor intenta de nuevo."
      );
      await snap.ref.update({ status: "completed", error: "Failed to download audio" });
      return;
    }

    if (!MediaDownloader.isValidAudioType(mediaResult.mimeType)) {
      await reply(
        "❌ Formato de audio no soportado. Por favor envía un audio válido."
      );
      await snap.ref.update({ status: "completed", error: "Invalid audio type" });
      return;
    }

    // Transcribe audio using Whisper
    logger.info("🎤 Transcribing audio note...");
    const transcriptionService = new TranscriptionService();
    const audioBuffer = Buffer.from(mediaResult.base64, "base64");
    const transcription = await transcriptionService.transcribeAudio(
      audioBuffer,
      mediaResult.mimeType,
      { userId: user.id }
    );

    if (!transcription) {
      await reply(
        "❌ No pude transcribir el audio. Asegúrate de hablar claro y en español."
      );
      await snap.ref.update({ status: "completed", error: "Transcription failed" });
      return;
    }

    logger.info("Audio transcription received");

    // Process transcription as text message
    await reply(
      `📝 Entendí: "${transcription}"\n\n⏳ Procesando...`
    );

    const item = snap.data() as WhatsAppQueueDocument;
    const spoken = readInput(transcription, item.createdAt.toDate());
    if (movementIntent(transcription)) {
      await proposeMovement(user, account, reply, item, transcription);
      await snap.ref.update({ status: "completed" });
      return;
    }
    if (spoken.invalid || transcription.length > 500 ||
        /^(?:transferir|transferencia|transferi)\b/.test(normalize(transcription))) {
      await reply(invalidAmount);
      await snap.ref.update({ status: "completed", error: "ambiguous audio" });
      return;
    }
    if (spoken.amount && spoken.description) {
      await finalizeAndRegisterExpense({
        user, account, reply, snap, channel: "audio", rawText: transcription,
        description: spoken.description, amount: spoken.amount, successTitle: "Gasto por voz",
      });
      return;
    }
    // Usa el modelo para frases con importes dictados en letras.
    const anthropicService = new AnthropicService();
    const parseResult = await anthropicService.parseExpenseMessage(
      transcription,
      { userId: user.id }
    );

    if (!parseResult.success || !parseResult.expenseData) {
      await reply(
        "❌ No pude identificar un gasto en tu audio. Intenta decir algo como:\n" +
        "\"Gasté 25 soles en almuerzo\" o \"50 en taxi\""
      );
      await snap.ref.update({ status: "completed", error: parseResult.error });
      return;
    }

    await finalizeAndRegisterExpense({
      user,
      account,
      reply,
      snap,
      channel: "audio",
      rawText: transcription,
      fechaExplicitISO: parseResult.expenseData.horaDictada ?
        new Date(parseResult.expenseData.fecha + "T" + parseResult.expenseData.horaDictada + "-05:00").toISOString() :
        undefined,
      description: parseResult.expenseData.descripcion,
      amount: parseResult.expenseData.monto,
      successTitle: "Gasto por voz",
      paymentHint: parseResult.expenseData.metodoPago || undefined,
      categoryHint: parseResult.expenseData.categoria || undefined,
    });
  } catch (error) {
    if (isTransientError(error)) throw error;
    if (isLowBalanceError(error)) {
      await handleLowBalance(reply, snap, error);
      return;
    }
    logger.error("Error processing audio message", errorLogFields(error));
    await reply(
      "❌ Error al procesar el audio. Por favor intenta de nuevo."
    );
    await snap.ref.update({
      status: "failed",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
}

/**
 * Process text messages (commands or expense descriptions)
 * @param {UserData} user - User data
 * @param {Account} account - Active account
 * @param {Reply} reply - Responde por el canal de entrada
 * @param {string} message - Text message content
 * @param {FirebaseFirestore.DocumentSnapshot} snap - Firestore document snapshot
 */
async function processTextMessage(
  user: UserData,
  account: Account,
  reply: Reply,
  message: string,
  snap: FirebaseFirestore.DocumentSnapshot
): Promise<void> {
  try {
    const item = snap.data() as WhatsAppQueueDocument;
    if (await handleGastosCommand(user, account, reply, item, message)) {
      await snap.ref.update({ status: "completed" });
      return;
    }

    // Account commands (usar cuenta / cuenta actual / cuenta principal)
    const accountCommand = MessageParser.parseAccountCommand(message);
    if (accountCommand) {
      await handleAccountCommand(user, account, reply, accountCommand);
      await snap.ref.update({ status: "completed" });
      return;
    }

    // Bot commands (saldo / ingreso / transferir / pendientes / historial)
    const botCommand = MessageParser.parseBotCommand(message);
    if (botCommand) {
      await handleBotCommand(user, account, reply, botCommand);
      await snap.ref.update({ status: "completed" });
      return;
    }

    // Consultas de solo-lectura ("cuanto gaste hoy", "mis categorias"…).
    const queryCmd = MessageParser.parseQueryCommand(message);
    if (queryCmd) {
      await handleQueryCommand(user, account, reply, queryCmd);
      await snap.ref.update({ status: "completed" });
      return;
    }

    // Editar el último gasto sin IDs (borrar / corregir monto).
    // Deja una acción pendiente de confirmación (sí/no).
    const editCmd = MessageParser.parseEditCommand(message);
    if (editCmd) {
      await handleEditCommand(user, reply, editCmd, item);
      await snap.ref.update({ status: "completed" });
      return;
    }

    // Check if it's a command
    const commandCheck = MessageParser.isCommandMessage(message);

    if (commandCheck.isCommand) {
      await handleCommand(user, reply, commandCheck.command || "");
      await snap.ref.update({ status: "completed" });
      return;
    }

    const parsedInput = readInput(message, item.createdAt.toDate());
    if (parsedInput.invalid || (parsedInput.date && !parsedInput.amount && !parsedInput.description)) {
      await reply(invalidAmount);
      await snap.ref.update({ status: "completed", error: "ambiguous input" });
      return;
    }
    // Try to parse as expense with regex first
    const parsedExpense = parsedInput.amount && parsedInput.description ? parsedInput : null;

    if (parsedExpense) {
      // Successfully parsed with regex
      await registerExpenseFromParsed(
        user,
        account,
        reply,
        parsedExpense.amount,
        parsedExpense.description,
        snap,
        message
      );
      return;
    }

    if (parsedInput.amount && !parsedInput.description) {
      await reply("Agrega una descripción al importe, por ejemplo *25 comida*.");
      await snap.ref.update({ status: "completed" });
      return;
    }

    // Fallback a IA: recién acá consume tokens → se aplica cuota
    // (los comandos/queries/regex de arriba no pasan por aquí).
    if (await aiQuotaBlocked(user.id, reply, snap)) return;

    logger.info("Using Anthropic to parse message");
    const anthropicService = new AnthropicService();
    const parseResult = await anthropicService.parseExpenseMessage(message, {
      userId: user.id,
    });

    if (!parseResult.success || !parseResult.expenseData) {
      logger.warn("Failed to parse expense");
      await reply(
        "❌ No pude entender el formato del gasto.\n\n" +
        "💡 Formatos correctos:\n" +
        "• \"50 almuerzo\"\n" +
        "• \"25.50 taxi con yape\"\n" +
        "• \"Gasté 15 soles en bodega\"\n\n" +
        "Escribe \"ayuda\" para más información."
      );
      await snap.ref.update({
        status: "completed",
        error: parseResult.error,
      });
      return;
    }

    // Save expense parsed by Anthropic
    await registerExpenseFromParsed(
      user,
      account,
      reply,
      parseResult.expenseData.monto,
      parseResult.expenseData.descripcion,
      snap,
      message,
      parseResult.expenseData.categoria,
      true
    );
  } catch (error) {
    if (isTransientError(error)) throw error;
    if (isLowBalanceError(error)) {
      await handleLowBalance(reply, snap, error);
      return;
    }
    logger.error("Error processing text message", errorLogFields(error));
    await reply(
      "❌ Error al procesar tu mensaje. Por favor intenta de nuevo."
    );
    await snap.ref.update({
      status: "failed",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
}

/**
 * Maps a classification matchedLevel to a learning_log decision source.
 * @param {string} level - matchedLevel from classify()
 * @return {LearningSource} learning_log source
 */
function levelToSource(level: string): LearningSource {
  if (level === "history") return "history";
  if (level === "llm") return "llm";
  if (level === "user_correction") return "user_correction";
  if (level === "default") return "default";
  return "regex";
}

interface FinalizeArgs {
  user: UserData;
  account: Account;
  reply: Reply;
  snap: FirebaseFirestore.DocumentSnapshot;
  channel: "text" | "image" | "audio";
  rawText: string;
  description: string;
  amount: number;
  successTitle: string;
  warning?: string;
  explicitCurrency?: string;
  paymentHint?: string;
  categoryHint?: string;
  classificationText?: string;
  fechaExplicitISO?: string;
  comercio?: string;
}

/**
 * Shared expense finalization: validate amount, classify, resolve payment /
 * currency / date, persist (expense + movement + saldo), log the decision
 * to learning_log and confirm to the user. ROADMAP § B.3–B.6 + § G.
 * @param {FinalizeArgs} args - Finalization arguments
 * @return {Promise<void>} resolves when done
 */
async function finalizeAndRegisterExpense(args: FinalizeArgs): Promise<void> {
  const inferenceService = new InferenceService();
  const expenseService = new ExpenseService();
  const learningLog = new LearningLogService();
  const { user, account, reply, snap } = args;

  const matchText = args.rawText || args.description;

  const amountCheck = MessageParser.validateAmount(args.amount);
  if (!amountCheck.ok || amountCheck.value === undefined) {
    await reply(
      `❌ ${amountCheck.error}\n\nEjemplo: "50 almuerzo"`
    );
    await snap.ref.update({ status: "completed", error: amountCheck.error });
    return;
  }
  const monto = amountCheck.value;

  const queueDoc = snap.data() as WhatsAppQueueDocument;
  const messageSid = queueDoc?.webhookBody?.MessageSid;
  const messageDate = queueDoc?.createdAt ?
    queueDoc.createdAt.toDate() :
    new Date();

  // Los proveedores pueden repetir una entrega.
  if (messageSid) {
    const dup = await expenseService.findByMessageSid(messageSid);
    if (dup) {
      logger.info(
        `Duplicate delivery for expense ${dup.id}, skipping`
      );
      await reply(
        "ℹ️ Este gasto ya estaba registrado. No lo dupliqué."
      );
      await snap.ref.update({ status: "completed", error: "duplicate" });
      return;
    }
  }

  const categories = await inferenceService.getCategories(user.id);
  const classificationText = searchWords(args.classificationText ?? matchText);
  const classification = await inferenceService.classify(
    user.id, classificationText, args.categoryHint, categories
  );
  const labels = labelsFor(categories, classification.categoria, classification.subcategoria);
  const methods = await inferenceService.getPaymentMethods(user.id);
  const paymentText = args.channel === "image" ? queueDoc.webhookBody.Body || "" : matchText;
  const payment = catalogPayment(paymentText, methods, args.paymentHint, account.cardType,
    paymentPreference(user, methods));
  if (!payment.options.length) {
    await reply(unavailable + (methods.length ? "\n\n" + methodList(methods) : ""));
    await snap.ref.update({ status: "completed" });
    return;
  }
  const ambiguous = payment.options.length > 1;
  const method = ambiguous ? undefined : payment.options[0];
  const metodoPago = method?.id ?? "";
  const paymentSource = payment.source;

  const currency = args.explicitCurrency ?
    { moneda: args.explicitCurrency, source: "text" as const } :
    inferenceService.resolveCurrency(matchText, account.moneda);

  let fechaISO: string;
  let dateSource: "regex" | "llm" | "message";
  if (args.fechaExplicitISO) {
    fechaISO = args.fechaExplicitISO;
    dateSource = "llm";
  } else {
    const parsed = readWhen(matchText, messageDate).date;
    if (parsed) {
      fechaISO = parsed.toISOString();
      dateSource = "regex";
    } else if (MessageParser.hasTemporalHint(matchText)) {
      // § G.1: el regex no resolvió pero hay pista temporal → LLM.
      const llmDate = await new AnthropicService().parseRelativeDate(
        matchText,
        messageDate.toISOString().slice(0, 10),
        { userId: user.id }
      );
      if (llmDate) {
        fechaISO = new Date(`${llmDate}T12:00:00`).toISOString();
        dateSource = "llm";
      } else {
        fechaISO = messageDate.toISOString();
        dateSource = "message";
      }
    } else {
      fechaISO = messageDate.toISOString();
      dateSource = "message";
    }
  }

  // § G.1: detección de monto atípico vs mediana del usuario. No bloquea
  // (el flujo es async); registra el gasto y lo marca para revisión.
  let amountFlagged = false;
  const recentAmounts = await expenseService.getRecentAmounts(user.id, 50);
  if (recentAmounts.length >= 8) {
    const sorted = [...recentAmounts].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ?
      sorted[mid] :
      (sorted[mid - 1] + sorted[mid]) / 2;
    if (median > 0 && monto > median * 10) {
      amountFlagged = true;
    }
  }

  const voucherType = inferenceService.inferVoucherType(matchText);

  if (currency.moneda !== account.moneda) {
    await reply("El gasto está en " + currency.moneda + " y " + account.nombre + " en " + account.moneda +
      ". Elige una cuenta compatible con *usar cuenta nombre* y reenvía el gasto.");
    await snap.ref.update({ status: "completed", error: "currency mismatch" });
    return;
  }
  const expense: ExpenseData = {
    userId: user.id,
    accountId: account.id,
    monto: monto,
    categoria: classification.categoria,
    descripcion: args.channel === "image" && classification.subcategoria ?
      receiptDescription(args.description, labels.category, classification.matchedTerm) : args.description,
    fecha: fechaISO,
    // La selección pendiente se reemplaza por un ID vigente antes de escribir.
    metodoPago,
    moneda: currency.moneda,
    subcategoria: classification.subcategoria,
    recurrente: false,
    reimbursementStatus: "pending",
    voucherType: voucherType,
    matchedTerm: classification.matchedTerm,
    matchedLevel: classification.matchedLevel,
    currencySource: currency.source,
    dateSource: dateSource,
    paymentMethodSource: paymentSource,
    needsClassification: classification.needsClassification,
    needsReview: false,
    amountFlagged: amountFlagged,
    ...(messageSid ? { messageSid } : {}),
  };
  const alternative = alternativeFor(classificationText, categories, classification);
  if (args.channel !== "text" || amountFlagged || ambiguous || payment.warning || args.warning || alternative) {
    const review = {
      account: account.nombre, ...labels, merchant: args.comercio ?? "", alternative,
      warnings: [
        args.warning || "", amountFlagged ? "Importe mayor de lo habitual." : "", payment.warning || "",
      ].filter(Boolean),
    };
    const preview = previewExpense(expense, review, method?.nombre);
    await new ChatActionService(user.id, queueDoc).propose({
      kind: "expense", expense, input: classificationText, channel: args.channel, review,
      cardType: account.cardType ?? null,
      ...(method ? { paymentName: method.nombre } : { options: payment.options, preview }),
    }, preview, reply);
    await snap.ref.update({ status: "completed" });
    return;
  }
  const saveResult = await expenseService.saveExpense(expense, method?.nombre, account.cardType);

  if (!saveResult.success) {
    logger.error("Failed to save expense");
    await reply(
      "❌ Error al registrar el gasto. Por favor intenta de nuevo."
    );
    await snap.ref.update({ status: "failed", error: saveResult.error });
    return;
  }

  // La confirmación de registro no implica que ya se aplicó el débito.
  triggerBalanceProjection(saveResult.expenseId!);

  await learningLog.append(user.id, {
    expenseId: saveResult.expenseId,
    type: "classification",
    input: {
      raw: matchText,
      normalized: MessageParser.normalizeForMatching(classificationText),
      channel: args.channel,
    },
    decision: {
      field: "categoria",
      value: classification.categoria,
      source: levelToSource(classification.matchedLevel),
      matchedTerm: classification.matchedTerm ?? undefined,
    },
  });

  let msg = `${args.successTitle}\n\n` +
    `💰 Monto: ${currency.moneda} ${monto.toFixed(2)}\n` +
    `📝 Descripción: ${args.description}\n` +
    `🏷️ Categoría: ${labels.category}\n` +
    `💳 Método: ${method?.nombre}`;
  if (classification.subcategoria) {
    msg += `\n📂 Subcategoría: ${labels.subcategory}`;
  }
  msg += "\nCuenta · " + account.nombre + (metodoPago === "efectivo" ? " (bolsillo)" : " (banco)") +
    "\nFecha · " + localStamp(fechaISO) + "\nEl saldo se actualizará por separado.";
  if (args.comercio) {
    msg += `\n🏪 Comercio: ${args.comercio}`;
  }
  if (classification.needsClassification) {
    msg += "\n\n⚠️ No pude clasificar este gasto. " +
      "Quedó como *sin_clasificar*; puedes crear la categoría/subcategoría " +
      "o escribir \"pendientes\" para clasificarlo después.";
  }

  if (amountFlagged) {
    msg += "\n\n⚠️ Este monto es inusualmente alto vs tu histórico. " +
      "Si fue un error, escribe \"pendientes\" para corregirlo.";
  }

  await reply(msg);
  await snap.ref.update({ status: "completed" });
  logger.info(
    `✅ ${args.channel} expense ${saveResult.expenseId}`
  );
}

/**
 * Register expense from parsed text/regex/Anthropic data
 * @param {UserData} user - User data
 * @param {Account} account - Active account
 * @param {Reply} reply - Responde por el canal de entrada
 * @param {number} amount - Expense amount
 * @param {string} description - Expense description
 * @param {FirebaseFirestore.DocumentSnapshot} snap - Firestore document snapshot
 * @param {string} rawText - Original message text
 * @param {string} [categoryHint] - Free-form category from the LLM (only
 *   when parsed by Anthropic; regex path has none)
 * @param {boolean} [confirm] - Revisar importes extraídos por IA antes de guardar.
 */
async function registerExpenseFromParsed(
  user: UserData,
  account: Account,
  reply: Reply,
  amount: number,
  description: string,
  snap: FirebaseFirestore.DocumentSnapshot,
  rawText: string,
  categoryHint?: string,
  confirm = false
): Promise<void> {
  try {
    await finalizeAndRegisterExpense({
      user,
      account,
      reply,
      snap,
      channel: "text",
      rawText: rawText,
      description: description,
      amount: amount,
      successTitle: "✅ *Gasto guardado*",
      warning: confirm ? "Verifica el importe interpretado." : undefined,
      categoryHint: categoryHint,
    });
  } catch (error) {
    logger.error("Error registering expense", errorLogFields(error));
    await reply(
      "❌ Error al registrar el gasto. Por favor intenta de nuevo."
    );
    await snap.ref.update({
      status: "failed",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  }
}

/**
 * Handle read-only queries: the bot should answer, not only record.
 * @param {UserData} user - User data
 * @param {Account} account - Active account (display currency)
 * @param {Reply} reply - Responde por el canal de entrada
 * @param {QueryCommand} cmd - Parsed query command
 * @return {Promise<void>} resolves when done
 */
async function handleQueryCommand(
  user: UserData,
  account: Account,
  reply: Reply,
  cmd: QueryCommand
): Promise<void> {
  const expenseService = new ExpenseService();
  const inferenceService = new InferenceService();
  const accountService = new AccountService();

  try {
    if (cmd.kind === "categories") {
      const cats = await inferenceService.getCategories(user.id);
      if (cats.length === 0) {
        await reply(
          "Aún no tienes categorías. Créalas en la app; mientras " +
          "tanto registro tus gastos como *sin_clasificar* y los " +
          "puedes ordenar luego (escribe *pendientes*)."
        );
        return;
      }
      const lines = cats
        .map((c) => {
          const subs = (c.subcategorias || [])
            .map((s) => s.nombre)
            .filter(Boolean);
          return (
            `• *${c.nombre}*` +
            (subs.length ? `\n   ${subs.join(", ")}` : "")
          );
        })
        .join("\n");
      await reply(
        `🏷️ *Tus categorías*\n\n${lines}`
      );
      return;
    }

    if (cmd.kind === "accounts") {
      const accts = await accountService.listCanonical(user.id);
      if (accts.length === 0) {
        await reply(
          "No encontré cuentas. Créalas en la app (sección Cuentas)."
        );
        return;
      }
      const lines = accts
        .map((a) => {
          const tags = [
            a.isPrimary ? "principal" : null,
            a.id === account.id ? "activa" : null,
          ]
            .filter(Boolean)
            .join(", ");
          return `• *${a.nombre}* (${a.moneda})${tags ? ` — ${tags}` : ""}`;
        })
        .join("\n");
      await reply(
        `💳 *Tus cuentas*\n\n${lines}\n\n` +
        "Cambia con: *usar cuenta <nombre>*"
      );
      return;
    }

    if (cmd.kind === "payments") {
      const methods = await inferenceService.getPaymentMethods(user.id);
      await reply(methods.length ? "💳 *Tus métodos de pago*\n\n" + methodList(methods) +
        "\n\nMenciona el método al enviar un gasto. Si hay varias tarjetas, te preguntaré cuál usaste." :
        "Configura tus métodos de pago en Gastos antes de registrar un gasto.");
      return;
    }

    // spent / list: resolver periodo a un rango.
    const period = MessageParser.resolveQueryPeriod(cmd.periodRaw);

    if (cmd.kind === "list") {
      const items = await expenseService.getExpensesBetween(
        user.id,
        period.start,
        period.end,
        15
      );
      if (items.length === 0) {
        await reply(
          `📭 No registraste gastos ${period.label}.`
        );
        return;
      }
      const lines = items
        .map(
          (it) =>
            `• ${it.moneda} ${it.monto.toFixed(2)} — ${it.descripcion}`
        )
        .join("\n");
      const total = items
        .reduce((acc, it) => acc + it.monto, 0)
        .toFixed(2);
      await reply(
        `🧾 *Gastos ${period.label}* (${items.length})\n\n${lines}\n\n` +
        `Σ ${account.moneda} ${total}`
      );
      return;
    }

    // cmd.kind === "spent"
    const summary = await expenseService.getSummaryBetween(
      user.id,
      period.start,
      period.end
    );

    if (cmd.categoria) {
      const cats = await inferenceService.getCategories(user.id);
      const catId = categoryIdForTerm(cmd.categoria, cats);
      const key = catId ?? cmd.categoria;
      const monto = summary.byCategory[key] ?? 0;
      const nombre =
        cats.find((c) => c.id === catId)?.nombre ?? cmd.categoria;
      await reply(
        `🏷️ *${nombre}* — ${period.label}\n` +
        `💰 ${account.moneda} ${monto.toFixed(2)}` +
        (monto === 0 ?
          "\n\n(0 gastos en esa categoría/periodo)" :
          "")
      );
      return;
    }

    if (summary.count === 0) {
      await reply(
        `📭 No registraste gastos ${period.label}.`
      );
      return;
    }
    const cats = await inferenceService.getCategories(user.id);
    const nameOf = (id: string): string =>
      id === "sin_clasificar" ?
        "sin clasificar" :
        cats.find((c) => c.id === id)?.nombre ?? id;
    const top = Object.entries(summary.byCategory)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([id, amt]) => `  • ${nameOf(id)}: ${amt.toFixed(2)}`)
      .join("\n");
    await reply(
      `📊 *${period.label}*\n\n` +
      `💰 Total de ${period.label}: ` +
      `${account.moneda} ${summary.total.toFixed(2)}\n` +
      `📝 ${summary.count} gastos\n\n` +
      `*Top categorías de ${period.label}:*\n${top}`
    );
  } catch (error) {
    logger.error("Error handling query command", errorLogFields(error));
    await reply(
      "❌ No pude obtener esa información. Intenta de nuevo."
    );
  }
}

// El importe se vuelve a comprobar en la transacción de confirmación.
async function handleEditCommand(
  user: UserData, reply: Reply, cmd: EditCommand, item: WhatsAppQueueDocument
): Promise<void> {
  const last = await new ExpenseService().getLastExpense(user.id);
  if (!last) {
    await reply("No encontré un gasto reciente para modificar.");
    return;
  }
  const amount = cmd.kind === "delete_last" ? null : MessageParser.validateAmount(cmd.monto).value;
  if (amount === undefined || amount === 0) {
    await reply("Escribe un importe mayor a cero.");
    return;
  }
  await new ChatActionService(user.id, item).propose({
    kind: "edit", expenseId: last.id, previous: last.monto, amount,
  }, (amount === null ? "¿Borrar el último gasto?" : "¿Corregir el último gasto?") +
    "\n" + last.descripcion + " · " + last.moneda + " " + last.monto.toFixed(2) +
    (amount === null ? "" : " → " + amount.toFixed(2)), reply);
}

async function handleBotCommand(
  user: UserData,
  account: Account,
  reply: Reply,
  cmd: BotCommand
): Promise<void> {
  const accountService = new AccountService();
  const expenseService = new ExpenseService();
  const learningLog = new LearningLogService();
  // El web app es dueño del saldo/ledger (decisión "Opción A"). Por
  // Las transferencias entre cuentas y el listado detallado siguen en la web.
  const appHint = process.env.WEBAPP_URL ?
    `:\n${process.env.WEBAPP_URL}` :
    " (sección *Cuentas*).";

  try {
    switch (cmd.kind) {
    case "saldo": {
      await reply(
        `🧮 *${account.nombre}*\n💱 ${account.moneda}\n` +
          `💰 Saldo: ${account.moneda} ${account.saldo.toFixed(2)}`
      );
      break;
    }
    case "saldos": {
      const all = await accountService.listCanonical(user.id);
      if (all.length === 0) {
        await reply("No tienes cuentas.");
        break;
      }
      const lines = all
        .map(
          (a) =>
            `• ${a.nombre}${a.isPrimary ? " (principal)" : ""}: ` +
            `${a.moneda} ${a.saldo.toFixed(2)}`
        )
        .join("\n");
      await reply(
        `🧮 *Saldos por cuenta*\n\n${lines}`
      );
      break;
    }
    case "movimientos": {
      await reply(
        "📜 El detalle de *movimientos* está en la app" +
        `${appHint}\n\n` +
        "Aquí puedo mostrarte tus gastos: escribe " +
        "*gastos de hoy*, *qué gasté esta semana* o *resumen*."
      );
      break;
    }
    case "ingreso": {
      await reply(buildHelpTopic("movimientos"));
      break;
    }
    case "transferir": {
      await reply(
        "💡 Las *transferencias entre cuentas* se hacen desde " +
        `la app${appHint}\n\n` +
        "Por WhatsApp registro gastos y te muestro tu *saldo* " +
        "(escribe *saldo* o *saldos*)."
      );
      break;
    }
    case "pendientes": {
      const pend = await expenseService.getPending(user.id, 15);
      if (pend.length === 0) {
        await reply(
          "✅ No tienes gastos pendientes."
        );
        break;
      }
      const lines = pend
        .map((p) => {
          const flags = [
            p.needsClassification ? "sin clasificar" : null,
            p.needsReview ? "revisar método" : null,
            p.amountFlagged ? "monto atípico" : null,
          ]
            .filter(Boolean)
            .join(", ");
          return (
            `• ${p.id}\n  ${p.moneda} ${p.monto.toFixed(2)} — ` +
            `${p.descripcion} (${flags})`
          );
        })
        .join("\n");
      await reply(
        `🗂️ *Pendientes*\n\n${lines}\n\n` +
          "Clasificar: clasificar <id> <categoria> [subcategoria]"
      );
      break;
    }
    case "clasificar": {
      const exp = await expenseService.getById(cmd.expenseId);
      if (!exp || exp.userId !== user.id) {
        await reply(
          `❌ No encontré el gasto ${cmd.expenseId}.`
        );
        break;
      }
      const ok = await expenseService.updateClassification(
        cmd.expenseId,
        cmd.categoria,
        cmd.subcategoria ?? null
      );
      if (!ok) {
        await reply(
          "❌ No pude actualizar la clasificación."
        );
        break;
      }
      await learningLog.append(user.id, {
        expenseId: cmd.expenseId,
        type: "user_correction",
        input: {
          raw: exp.descripcion,
          normalized: MessageParser.normalizeForMatching(exp.descripcion),
          channel: "text",
        },
        decision: {
          field: "categoria",
          value: cmd.categoria,
          source: "user_correction",
        },
      });
      await reply(
        `✅ Reclasificado a *${cmd.categoria}*` +
          `${cmd.subcategoria ? ` / ${cmd.subcategoria}` : ""}. ` +
          "Lo recordaré."
      );
      break;
    }
    case "historial": {
      const recent = await learningLog.getRecent(user.id, 10);
      if (recent.length === 0) {
        await reply(
          "Aún no tengo historial de aprendizaje tuyo."
        );
        break;
      }
      const lines = recent
        .map(
          (e) =>
            `• "${e.input.raw}" → ${e.decision.field}=` +
            `${e.decision.value} (${e.decision.source})`
        )
        .join("\n");
      await reply(
        `🧠 *Tu historial reciente*\n\n${lines}\n\n` +
          "Escribe \"olvidar historial\" para borrarlo."
      );
      break;
    }
    case "olvidar_historial_prompt": {
      await reply(
        "⚠️ Esto borrará *todo* lo que aprendí de tus " +
        "clasificaciones y no se puede deshacer.\n\n" +
        "Si estás seguro, responde: *olvidar historial confirmar*"
      );
      break;
    }
    case "olvidar_historial": {
      await learningLog.softDeleteAll(user.id);
      await reply(
        "🗑️ Listo. Borré tu historial de aprendizaje."
      );
      break;
    }
    }
  } catch (error) {
    logger.error("Error handling bot command", errorLogFields(error));
    await reply(
      "❌ Error al procesar el comando. Intenta de nuevo."
    );
  }
}

/**
 * Handle account commands (usar cuenta / cuenta actual / cuenta principal)
 * @param {UserData} user - User data
 * @param {Account} account - Currently active account
 * @param {Reply} reply - Responde por el canal de entrada
 * @param {object} cmd - Parsed account command
 */
async function handleAccountCommand(
  user: UserData,
  account: Account,
  reply: Reply,
  cmd: { kind: "use" | "current" | "primary"; nombre?: string }
): Promise<void> {
  const accountService = new AccountService();

  if (cmd.kind === "current") {
    await reply(
      `💳 *Cuenta activa:* ${account.nombre}\n` +
        `💱 Moneda: ${account.moneda}\n` +
        `💰 Saldo: ${account.moneda} ${account.saldo.toFixed(2)}`
    );
    return;
  }

  if (cmd.kind === "primary") {
    if (!await accountService.clearSessionAccount(user.id)) {
      await reply("No pude restablecer la cuenta. Escribe *cuenta actual* para revisarla.");
      return;
    }
    const primary = await accountService.getPrimary(user.id);
    await reply(
      primary ?
        `✅ Volviste a tu cuenta principal: *${primary.nombre}*` :
        "✅ Sesión de cuenta restablecida a la principal."
    );
    return;
  }

  const target = cmd.nombre ?
    await accountService.findByNombre(user.id, cmd.nombre) :
    null;

  if (!target) {
    const all = await accountService.listByUser(user.id);
    const names = all.map((a) => `• ${a.nombre}`).join("\n");
    await reply(
      `❌ No encontré la cuenta "${cmd.nombre}".\n\n` +
        `Tus cuentas:\n${names}`
    );
    return;
  }

  if (!await accountService.setSessionAccount(user.id, target.id)) {
    await reply("No pude cambiar de cuenta. Comprueba *cuenta actual* antes de registrar.");
    return;
  }
  await reply(
    `✅ Cuenta activa: *${target.nombre}* (${target.moneda}).\n` +
      "Se mantendrá durante 30 minutos. " +
      "Escribe \"cuenta principal\" para volver."
  );
}

/**
 * Handle command messages
 * @param {UserData} user - User data
 * @param {Reply} reply - Responde por el canal de entrada
 * @param {string} command - Command string
 */
async function handleCommand(user: UserData, reply: Reply, command: string): Promise<void> {
  const expenseService = new ExpenseService();

  switch (command) {
  case "resumen": {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const summary = await expenseService.getExpenseSummary(user.id);

    if (summary.count === 0) {
      await reply(
        "📊 No tienes gastos registrados todavía.\n\n" +
          "Envía un mensaje como:\n" +
          "• \"50 almuerzo\"\n" +
          "• \"25 taxi\"\n" +
          "O envía una foto de tu comprobante."
      );
      return;
    }

    const categoryList = Object.entries(summary.byCategory)
      .map(([cat, amount]) => `  • ${cat}: S/ ${amount.toFixed(2)}`)
      .join("\n");

    // Bolsillo agregado por moneda (misma semántica que el card "Efectivo
    // en Bolsillo" del Dashboard web). Solo muestra monedas con saldo ≠ 0
    // para no ruidar; si no hay nada, omite el bloque entero. PEN → "S/"
    // para mantener consistencia con el resto del resumen.
    const accountService = new AccountService();
    const cashByCurrency = await accountService.getCashByCurrency(user.id);
    const cashEntries = Object.entries(cashByCurrency)
      .filter(([, amt]) => amt !== 0)
      .sort(([a], [b]) => a.localeCompare(b));
    const fmtCurrency = (cur: string): string => cur === "PEN" ? "S/" : cur;
    const cashBlock = cashEntries.length > 0 ?
      "\n\n👛 *Efectivo en bolsillo:*\n" +
        cashEntries
          .map(([cur, amt]) => `  • ${fmtCurrency(cur)} ${amt.toFixed(2)}`)
          .join("\n") :
      "";

    const message = "📊 *Resumen de Gastos*\n\n" +
        `💰 Total: S/ ${summary.total.toFixed(2)}\n` +
        `📝 Cantidad: ${summary.count} gastos\n\n` +
        `*Por categoría:*\n${categoryList}` +
        cashBlock;

    await reply(message);
    break;
  }

  case "inicio": {
    await reply(
      buildOnboarding(user.name)
    );
    break;
  }

  default: {
    await reply(
      "❌ Comando no reconocido. Escribe \"ayuda\" para ver los comandos disponibles."
    );
  }
  }
}

/**
 * ¿El error de Firestore es ALREADY_EXISTS? (`.create()` sobre un doc que
 * ya existe; gRPC code 6). Base de la idempotencia del webhook (rec. #3
 * docs/AUDIT.md): un reintento de Twilio con el mismo MessageSid no
 * encola un 2º doc.
 * @param {unknown} e Error a inspeccionar.
 * @return {boolean} true si el doc ya existía.
 */
function isAlreadyExists(e: unknown): boolean {
  const x = e as { code?: number | string; message?: string };
  return (
    x?.code === 6 ||
    x?.code === "already-exists" ||
    (typeof x?.message === "string" && /already exists/i.test(x.message))
  );
}

export const metaWebhook = onRequest(
  {
    secrets: metaEnabled ? [META_APP_SECRET, META_VERIFY_TOKEN, META_PHONE_NUMBER_ID] : [],
    maxInstances: 50,
    memory: "256MiB",
    timeoutSeconds: 20,
  },
  async (req, res) => {
    const phoneId = process.env.META_PHONE_NUMBER_ID;
    if (!metaEnabled || !phoneId || !/^\d+$/.test(phoneId)) {
      res.sendStatus(503);
      return;
    }
    if (req.method === "GET") {
      const challenge = metaChallenge(req.query, META_VERIFY_TOKEN.value());
      if (challenge === null) {
        res.sendStatus(403);
        return;
      }
      res.status(200).type("text/plain").send(challenge);
      return;
    }
    if (req.method !== "POST") {
      res.sendStatus(405);
      return;
    }
    if (!validMetaSignature(req.rawBody, req.get("x-hub-signature-256"), META_APP_SECRET.value())) {
      res.sendStatus(403);
      return;
    }
    try {
      const items = metaQueueItems(req.body, phoneId);
      const db = admin.firestore();
      for (const item of items) {
        try {
          await enqueueMetaItem(db, item);
        } catch (error) {
          // Un lote puede repetirse tras una escritura parcial.
          if (!isAlreadyExists(error)) throw error;
        }
      }
      res.sendStatus(200);
    } catch {
      logger.error("No se pudo guardar el lote de WhatsApp Cloud API");
      res.sendStatus(500);
    }
  }
);

/**
 * Twilio WhatsApp webhook. Valida X-Twilio-Signature y encola el mensaje
 * en whatsapp_queue (lo procesa processWhatsAppQueue vía onCreate).
 * Reemplaza el "Phase 1" externo. ROADMAP § A.3.
 */
export const twilioWebhook = onRequest(
  {
    secrets: twilioEnabled ? [TWILIO_AUTH_TOKEN] : [],
    // Ingesta liviana (valida firma + 1 create). Más headroom que el
    // global y timeout corto: si tarda, Twilio reintenta (idempotente
    // por MessageSid). Concurrencia default (80) intacta.
    maxInstances: 50,
    memory: "256MiB",
    timeoutSeconds: 20,
  },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("Method Not Allowed");
      return;
    }
    if (!twilioEnabled) {
      res.sendStatus(503);
      return;
    }
    const authToken = process.env.TWILIO_AUTH_TOKEN;
    if (!authToken) {
      logger.error("twilioWebhook: TWILIO_AUTH_TOKEN no configurado");
      res.status(500).send("Server misconfigured");
      return;
    }
    if (!validateTwilioRequest(authToken, req)) {
      res.status(403).send("Invalid signature");
      return;
    }
    const body = (req.body || {}) as Record<string, string>;
    if (!body.From) {
      res.status(400).send("Missing From");
      return;
    }
    try {
      const doc = buildQueueDocFromTwilio(body);
      const sid = doc.webhookBody.MessageSid;
      const col = admin.firestore().collection("whatsapp_queue");
      const payload = { ...doc, createdAt: Timestamp.now() };
      if (sid) {
        // ID determinístico = MessageSid. Un reintento de Twilio (mismo
        // MessageSid) → .create() lanza ALREADY_EXISTS → NO se encola un
        // 2º doc ni se dispara un 2º pipeline (elimina la carrera de
        // duplicados de raíz; rec. #3 docs/AUDIT.md).
        try {
          await col.doc(sid).create(payload);
          logger.info(`twilioWebhook: encolado ${sid}`);
        } catch (e) {
          if (isAlreadyExists(e)) {
            logger.info(`twilioWebhook: duplicado ${sid} ya encolado, ignorado`);
          } else {
            throw e;
          }
        }
      } else {
        logger.warn(
          "twilioWebhook: sin MessageSid; encolado con id autogenerado (sin dedupe)"
        );
        await col.add(payload);
      }
      res.set("Content-Type", "text/xml");
      res.status(200).send("<Response></Response>");
    } catch (error) {
      logger.error("twilioWebhook: error encolando", error);
      res.status(500).send("Internal error");
    }
  }
);

/**
 * Export de gastos en CSV. Requiere `Authorization: Bearer <Firebase ID
 * token>`; exporta solo los expenses del uid del token. Query opcional
 * `?month=YYYY-MM`. Backend-shaped: habilita un dashboard/export sin abrir
 * `firestore.rules` a lectura directa. ROADMAP § A.4.
 */
export const exportExpenses = onRequest(async (req, res) => {
  if (req.method !== "GET") {
    res.status(405).send("Method Not Allowed");
    return;
  }
  const authz = (req.headers.authorization as string) || "";
  const bearer = authz.match(/^Bearer (.+)$/);
  if (!bearer) {
    res.status(401).send("Missing bearer token");
    return;
  }
  let uid: string;
  try {
    const decoded = await admin.auth().verifyIdToken(bearer[1]);
    uid = decoded.uid;
  } catch (error) {
    logger.warn("exportExpenses: token inválido", error);
    res.status(401).send("Invalid token");
    return;
  }

  const monthQ =
    typeof req.query.month === "string" ? req.query.month : undefined;
  const month = monthQ && /^\d{4}-\d{2}$/.test(monthQ) ? monthQ : undefined;

  try {
    const expenseService = new ExpenseService();
    const rows = await expenseService.getForExport(uid, month);
    const headers = [
      "fecha",
      "monto",
      "moneda",
      "categoria",
      "subcategoria",
      "descripcion",
      "metodoPago",
      "voucherType",
      "accountId",
    ];
    const csv = toCsv(
      headers,
      rows.map((r) => [
        r.fecha,
        r.monto,
        r.moneda,
        r.categoria,
        r.subcategoria,
        r.descripcion,
        r.metodoPago,
        r.voucherType,
        r.accountId,
      ])
    );
    const fname = `gastos${month ? "-" + month : ""}.csv`;
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${fname}"`);
    res.status(200).send(csv);
  } catch (error) {
    logger.error("exportExpenses: error", error);
    res.status(500).send("Internal error");
  }
});

/**
 * Health check endpoint
 */
export const healthCheck = onRequest((req, res) => {
  res.json({
    status: "ok",
    timestamp: new Date().toISOString(),
    service: "gastos-firebase-functions",
    features: {
      textParsing: true,
      imageParsing: true,
      audioParsing: true,
      categoryInference: true,
      userValidation: true,
      accounts: true,
      learningLog: true,
    },
  });
});

/**
 * Observabilidad: única superficie de alerta para fallos del pipeline.
 * Capta cualquier transición de `whatsapp_queue.status` → "failed" (sin
 * importar qué camino la causó) y emite un log estructurado estable.
 * Configurar en Cloud Logging una alert policy con el filtro:
 *   resource.type="cloud_run_revision"
 *   jsonPayload.event="whatsapp_queue_failed"
 *   severity=ERROR
 * Trade-off: se invoca en cada update del doc (pending/processing/…), pero
 * el guard retorna temprano salvo en la transición a failed (costo ~nulo).
 */
export const onWhatsAppQueueFailed = onDocumentUpdated(
  "whatsapp_queue/{queueId}",
  (event) => {
    const change = event.data;
    if (!change) return;
    const before = change.before.data() as
      | WhatsAppQueueDocument
      | undefined;
    const after = change.after.data() as
      | WhatsAppQueueDocument
      | undefined;
    if (!after) return;
    if (before?.status === "failed" || after.status !== "failed") return;

    logger.error("ALERT whatsapp_queue_failed", {
      event: "whatsapp_queue_failed",
      queueId: event.params.queueId,
      provider: after.provider ?? "twilio",
      retryCount: after.retryCount,
    });
  }
);

// Reprocesador de la cola (rec. #1 docs/AUDIT.md). `onDocumentCreated` solo
// dispara en la CREACIÓN: sin esto, un doc que el catch dejó en `pending`
// no lo reprocesa NADIE → pérdida silenciosa. Cada 2 min:
//  A. `processing` huérfano (la función crasheó a mitad) > 10 min → vuelve
//     a `pending` para que se reprocese.
//  B. `pending` con retryCount ≤ 3 y NO recién creado (se respeta la
//     ventana del onCreate) → claim atómico pending→processing →
//     handleQueueDoc (su catch aplica la política de reintento/failed).
//  C. `pending` con retryCount > 3 → `whatsapp_queue_stuck` (rec. #6:
//     superficie de alerta para items que no progresan). Ver
//     ops/alert-policy.json.
// Solo queries de igualdad por un campo (status) → índice automático; NO
// requiere índice compuesto nuevo (rules/indexes son de otro repo, §7).
const QUEUE_STALE_MS = 90_000;
const PROCESSING_ORPHAN_MS = 10 * 60_000;
const MAX_QUEUE_RETRY = 3;

export const reprocessPendingQueue = onSchedule(
  {
    schedule: "every 2 minutes",
    // Reprocesa hasta 10 pipelines/corrida (cada uno ~descarga+IA): 10×~10s
    // holgado bajo 300s. El resto se drena en la corrida siguiente (2 min).
    timeoutSeconds: 300,
    secrets: [
      ...channelSecrets,
      ANTHROPIC_API_KEY,
      OPENAI_API_KEY,
      CRON_SECRET,
    ],
  },
  async () => {
    const db = admin.firestore();
    const now = Date.now();

    // En modo Meta los pendientes antiguos no deben ocupar el cupo del recuperador.
    const queue = db.collection("whatsapp_queue");
    const activeQueue = provider === "meta" ? queue.where("provider", "==", "meta") : queue;

    // A. processing huérfano → pending
    const procSnap = await activeQueue
      .where("status", "==", "processing")
      .limit(50)
      .get();
    for (const doc of procSnap.docs) {
      const d = doc.data() as WhatsAppQueueDocument;
      if (!acceptsQueueItem(d)) continue;
      const ts = d.processedAt?.toMillis() ?? d.createdAt?.toMillis() ?? 0;
      if (now - ts < PROCESSING_ORPHAN_MS) continue;
      await doc.ref.update({ status: "pending" });
      logger.warn("whatsapp_queue: processing huérfano → pending", {
        queueId: doc.id,
        provider: d.provider ?? "twilio",
      });
    }

    // B/C. pending (cap 10/corrida: cada reproceso es un pipeline caro;
    // el cap acota el timeout y el fan-out de IA, drena en las siguientes).
    const pendSnap = await activeQueue
      .where("status", "==", "pending")
      .limit(10)
      .get();
    for (const doc of pendSnap.docs) {
      const d = doc.data() as WhatsAppQueueDocument;
      if (!acceptsQueueItem(d)) continue;
      const retry = d.retryCount ?? 0;
      const createdMs = d.createdAt?.toMillis() ?? 0;
      // Recién creado: lo está tomando (o lo tomará) el onCreate.
      if (now - createdMs < QUEUE_STALE_MS) continue;
      if (retry > MAX_QUEUE_RETRY) {
        logger.error("ALERT whatsapp_queue_stuck", {
          event: "whatsapp_queue_stuck",
          queueId: doc.id,
          provider: d.provider ?? "twilio",
          retryCount: retry,
        });
        continue;
      }
      logger.info("reprocessPendingQueue: reprocesando", {
        queueId: doc.id,
        retry,
      });
      try {
        await handleQueueDoc(doc, doc.id);
      } catch (err) {
        logger.error("reprocessPendingQueue: handleQueueDoc lanzó", {
          queueId: doc.id,
          ...errorLogFields(err),
        });
      }
    }
  }
);

// Respaldo del débito de saldo (GIYC-2). Si falla el disparo inmediato de
// `triggerBalanceProjection`, el gasto queda con `balanceApplied: false`.
// Cada 5 minutos se comprueba si hay pendientes y solo entonces se llama a la
// API, que aplica el débito de forma idempotente. Sustituye al cron de GitHub
// Actions del backend (desactivado por inactividad desde agosto de 2026).
export const balanceProjectionSweep = onSchedule(
  {
    schedule: "every 5 minutes",
    timeZone: "America/Lima",
    timeoutSeconds: 120,
    retryCount: 0,
    secrets: [CRON_SECRET],
  },
  async () => {
    const baseUrl = process.env.BACKEND_BASE_URL;
    const secret = process.env.CRON_SECRET;
    if (!baseUrl || !secret) {
      logger.error("balance_sweep_misconfigured", { hasBaseUrl: Boolean(baseUrl), hasSecret: Boolean(secret) });
      throw new Error("balanceProjectionSweep requiere BACKEND_BASE_URL y CRON_SECRET");
    }
    const result = await sweepPendingBalances({
      readPending: firestorePending(admin.firestore()),
      runProjection: httpProjection(baseUrl, secret),
      now: Date.now,
    });
    if (result.errors > 0) logger.warn("balance_sweep_errors", { errors: result.errors });
    switch (result.outcome) {
    case "idle":
      logger.debug("balance_sweep_idle");
      return;
    case "applied":
      logger.info("balance_sweep_applied", result);
      return;
    case "stuck":
      logger.error("balance_projection_stuck", result);
      return;
    case "failed":
      logger.error("balance_sweep_failed", result);
      throw new Error("balance-run falló: " + result.reason);
    }
  }
);

// Hard-delete de learning_log soft-deleted (rec. #4 docs/AUDIT.md). Sin
// esto, "olvidar historial" solo marcaba `deletedAt` y los docs crecían
// sin cota. Retención configurable por env `LEARNING_LOG_PURGE_DAYS`
// (default 30). Best-effort: si falla, lo reintenta la corrida siguiente.
export const purgeDeletedLearningLog = onSchedule(
  { schedule: "every 24 hours", timeoutSeconds: 300 },
  async () => {
    const days = Number(process.env.LEARNING_LOG_PURGE_DAYS ?? 30);
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    try {
      const n = await new LearningLogService().purgeSoftDeleted(cutoff);
      logger.info(`purgeDeletedLearningLog: ${n} entradas borradas`, {
        olderThanDays: days,
      });
    } catch (err) {
      logger.error("purgeDeletedLearningLog falló", err);
    }
  }
);
