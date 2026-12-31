import type { UserData } from "../types";
import { webOrigin } from "./guest-welcome";

// La misma regla que aplica la API al vincular (meta-link.ts). Sin fecha válida, la promoción no cuenta.
export function hasPlan(user: Pick<UserData, "role" | "promoExpiresAt">, now = Date.now()): boolean {
  if (user.role === "admin" || user.role === "pro") return true;
  if (user.role !== "promocional" || !user.promoExpiresAt) return false;
  const until = user.promoExpiresAt;
  const date = typeof until === "object" && "toDate" in until ? until.toDate() : new Date(until);
  return date.getTime() > now;
}

export function planEnded(): string {
  const web = webOrigin();
  return "🔒 Tu plan *Gastos PRO* ya no está activo, así que no guardé este mensaje.\n\n" +
    "Tus gastos y cuentas siguen en la app:\n" + web + "\n\n" +
    "Para volver a usar WhatsApp, entra en *Configuración → Perfil* y pulsa *Solicitar cuenta PRO*.\n" +
    web + "/configuracion?tab=perfil";
}
