export interface Choice { id: string; title: string }
export type Reply = (message: string, choices?: Choice[]) => Promise<boolean>;

export const menuChoices: Choice[] = [
  { id: "gd_expense", title: "Registrar gasto" },
  { id: "gd_wallet", title: "Mi bolsillo" },
  { id: "gd_help", title: "Ver opciones" },
];

export const walletChoices: Choice[] = [
  { id: "gd_movements", title: "Retirar o abonar" },
  { id: "gd_default", title: "Método habitual" },
  { id: "gd_accounts", title: "Mis cuentas" },
];

export const methodChoices: Choice[] = [
  { id: "gd_cash", title: "Efectivo" },
  { id: "gd_yape", title: "Yape" },
  { id: "gd_card", title: "Tarjeta" },
];

const commands: Record<string, string> = {
  gd_expense: "ayuda gastos", gd_wallet: "saldo", gd_help: "ayuda",
  gd_movements: "ayuda movimientos", gd_default: "configurar pago",
  gd_accounts: "mis cuentas", gd_cash: "pago habitual efectivo",
  gd_yape: "pago habitual yape", gd_card: "pago habitual tarjeta",
  gd_feedback: "reportar mejora", gd_summary: "resumen hoy",
  gd_guest_connect: "conectar", gd_guest_pro: "conocer pro",
};

export function choiceCommand(id: unknown): string | null {
  if (typeof id !== "string") return null;
  if (/^gd_(yes|no|class|pick_[1-3]|pay_[1-3])_[a-f0-9]{24}$/.test(id)) return id;
  return Object.prototype.hasOwnProperty.call(commands, id) ? commands[id] : null;
}

export function confirmChoices(id: string, classify = false): Choice[] {
  return [
    { id: "gd_yes_" + id, title: "Confirmar" },
    ...(classify ? [{ id: "gd_class_" + id, title: "Cambiar categoría" }] : []),
    { id: "gd_no_" + id, title: "Cancelar" },
  ];
}
