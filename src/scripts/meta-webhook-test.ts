import { defineSecret } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";
import { metaChallenge, validMetaSignature } from "../utils/meta-webhook";

// Entrada independiente de diagnóstico. No se importa desde index.ts ni inicia
// firebase-admin. No tiene acceso al token de envío y no almacena el contenido.
const secret = defineSecret("META_APP_SECRET");
const verify = defineSecret("META_VERIFY_TOKEN");

export const metaWebhookTest = onRequest(
  {
    region: "us-central1",
    secrets: [secret, verify],
    invoker: "public",
    minInstances: 0,
    maxInstances: 1,
    memory: "256MiB",
    timeoutSeconds: 10,
  },
  (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET") {
      const challenge = metaChallenge(req.query, verify.value());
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
    if (!req.rawBody || !validMetaSignature(req.rawBody, req.get("x-hub-signature-256"), secret.value())) {
      res.sendStatus(403);
      return;
    }
    // El único dato registrado es la recepción de un POST auténtico.
    console.info("Gepres Design: webhook de prueba autenticado");
    res.sendStatus(200);
  }
);
