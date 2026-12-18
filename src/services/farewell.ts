import type { WhatsAppQueueDocument } from "../types";

export const farewell = "👋 *¡Hasta pronto!* Desconectamos este WhatsApp de *Gastos*.\n\n" +
  "Tus cuentas y movimientos siguen guardados. Cuando quieras volver, " +
  "abre *Gastos → Configuración → WhatsApp* y vuelve a vincular tu número.\n\n" +
  "Gracias por organizar tus gastos con *Gepres Design*. 💚";

// La baja ya se confirmó en la API. No consultar ni modificar el perfil.
export async function sendFarewell(
  data: WhatsAppQueueDocument, linked: () => Promise<boolean>, send: (text: string) => Promise<boolean>
) {
  if (data.provider !== "meta" || !data.farewellUntilMs ||
    !Number.isSafeInteger(data.farewellUntilMs) ||
    data.farewellUntilMs <= Date.now() || await linked()) return "skipped";
  return await send(farewell) ? "accepted" : "rejected";
}
