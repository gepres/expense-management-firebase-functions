import { getFirestore, Timestamp } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { Account, CreateAccountInput, WhatsAppSession } from "../types";

const DEFAULT_MONEDA = "PEN";
const SESSION_TTL_MINUTES_DEFAULT = 30;
const SESSION_DOC_ID = "whatsapp";

// El usuario existe pero no tiene ninguna cuenta en la colección canónica
// `accounts` (dueña: web app). El bot no crea cuentas → es un dead-end que
// el caller debe convertir en un mensaje guiado, no en un retry/fallo.
export class NoCanonicalAccountError extends Error {
  constructor(public readonly userId: string) {
    super(`Usuario ${userId} sin cuentas en la coleccion canonica accounts`);
    this.name = "NoCanonicalAccountError";
  }
}

export class AccountService {
  private db: FirebaseFirestore.Firestore;

  constructor() {
    this.db = getFirestore();
  }

  private accountsCol(userId: string): FirebaseFirestore.CollectionReference {
    return this.db.collection("users").doc(userId).collection("accounts");
  }

  private sessionDoc(userId: string): FirebaseFirestore.DocumentReference {
    return this.db
      .collection("users")
      .doc(userId)
      .collection("sessions")
      .doc(SESSION_DOC_ID);
  }

  async getById(userId: string, accountId: string): Promise<Account | null> {
    if (!accountId || accountId.includes("/")) return null;
    const snap = await this.db.collection("accounts").doc(accountId).get();
    const data = snap.data();
    if (!data || data.userId !== userId || data.status === "archived") return null;
    return AccountService.mapCanonical(snap);
  }

  async listByUser(userId: string): Promise<Account[]> {
    return this.listCanonical(userId);
  }

  async getPrimary(userId: string): Promise<Account | null> {
    const accounts = await this.listCanonical(userId);
    return accounts.find((a) => a.isPrimary) ?? accounts[0] ?? null;
  }

  async findByNombre(userId: string, nombre: string): Promise<Account | null> {
    const name = nombre.trim().toLowerCase();
    const found = (await this.listCanonical(userId)).filter((a) => a.nombre.trim().toLowerCase() === name);
    return found.length === 1 ? found[0] : null;
  }

  // Crea una cuenta. Si `isPrimary` es true y ya existe otra primary, el
  // caller debe llamar a `setPrimary` después para mantener la invariante
  // de "exactamente una principal". No escribe el movement de apertura: si
  // `saldoInicial > 0`, el caller persiste un Movement "ingreso" con
  // metadata.aperturaInicial para no romper la coherencia ledger ↔ saldo.
  async createAccount(
    userId: string,
    input: CreateAccountInput
  ): Promise<Account | null> {
    try {
      const now = Timestamp.now();
      const saldoInicial = input.saldoInicial ?? 0;
      const docRef = this.accountsCol(userId).doc();
      // Firestore rechaza `undefined`: omitir opcionales ausentes.
      const account: Record<string, unknown> = {
        nombre: input.nombre,
        isPrimary: input.isPrimary ?? false,
        moneda: input.moneda,
        saldo: saldoInicial,
        saldoInicial,
        createdAt: now,
        updatedAt: now,
      };
      if (input.tipo !== undefined) account.tipo = input.tipo;
      if (input.saldoMinimoAlerta !== undefined) {
        account.saldoMinimoAlerta = input.saldoMinimoAlerta;
      }
      await docRef.set(account);
      logger.info(
        `Account created for user ${userId}: ${docRef.id} (${input.nombre})`
      );
      return { id: docRef.id, ...(account as Omit<Account, "id">) };
    } catch (error) {
      logger.error("Error creating account:", error);
      return null;
    }
  }

  // Marca `accountId` como primary y desmarca las otras del usuario.
  // Transacción Firestore para mantener la invariante.
  async setPrimary(userId: string, accountId: string): Promise<boolean> {
    try {
      await this.db.runTransaction(async (tx) => {
        const allSnap = await tx.get(this.accountsCol(userId));
        for (const doc of allSnap.docs) {
          tx.update(doc.ref, {
            isPrimary: doc.id === accountId,
            updatedAt: Timestamp.now(),
          });
        }
      });
      return true;
    } catch (error) {
      logger.error("Error setting primary account:", error);
      return false;
    }
  }

  // La sesión de WhatsApp, el menú y el débito comparten la colección de la web.
  async resolveActiveAccount(userId: string): Promise<Account> {
    const account = await this.getSessionAccount(userId) ?? await this.getPrimary(userId);
    if (!account) throw new NoCanonicalAccountError(userId);
    return account;
  }

  // Mapea un doc de la colección canónica `accounts` (campos del web app:
  // name/currency/isDefault/bankBalance/cashBalance) al modelo `Account`.
  private static mapCanonical(
    doc: FirebaseFirestore.DocumentSnapshot
  ): Account {
    const d = doc.data() as Record<string, unknown>;
    return {
      id: doc.id,
      nombre: (d.name as string) ?? "Cuenta",
      ...((d.type === "bank" || d.type === "card") && (d.cardType === "debit" || d.cardType === "credit") ?
        { cardType: d.cardType } : {}),
      isPrimary: (d.isDefault as boolean) ?? false,
      moneda: (d.currency as string) ?? DEFAULT_MONEDA,
      bankBalance: Number(d.bankBalance ?? 0),
      cashBalance: Number(d.cashBalance ?? 0),
      saldo:
        ((d.bankBalance as number) ?? 0) + ((d.cashBalance as number) ?? 0),
      saldoInicial: 0,
      createdAt: (d.createdAt as Account["createdAt"]) ?? Timestamp.now(),
      updatedAt: (d.updatedAt as Account["updatedAt"]) ?? Timestamp.now(),
    };
  }

  // Bolsillo total agregado por moneda. Misma semántica que el card
  // "Efectivo en Bolsillo" del Dashboard web (Dashboard.tsx:130-137): suma
  // `cashBalance` de las cuentas del usuario con `status === "active"`
  // (cuentas sin `status` cuentan como activas — compat con docs viejos).
  // Lee crudo (no usa `mapCanonical`) para evitar inflar el tipo `Account`
  // con la dualidad bank/cash. Devuelve `{}` si no hay cuentas o falla la
  // lectura — el caller decide si oculta el bloque.
  async getCashByCurrency(userId: string): Promise<Record<string, number>> {
    try {
      const snap = await this.db
        .collection("accounts")
        .where("userId", "==", userId)
        .get();
      const out: Record<string, number> = {};
      for (const doc of snap.docs) {
        const d = doc.data() as Record<string, unknown>;
        const status = d.status as string | undefined;
        if (status && status !== "active") continue;
        const currency = (d.currency as string) ?? DEFAULT_MONEDA;
        const cash = (d.cashBalance as number) ?? 0;
        out[currency] = (out[currency] ?? 0) + cash;
      }
      return out;
    } catch (error) {
      logger.error("Error getting cash by currency:", error);
      return {};
    }
  }

  // Cuentas reales del usuario (colección canónica, las que referencian los
  // expenses). Distinto de listByUser (modelo legacy users/{uid}/accounts).
  async listCanonical(userId: string): Promise<Account[]> {
    try {
      const snap = await this.db
        .collection("accounts")
        .where("userId", "==", userId)
        .get();
      return snap.docs.filter((doc) => doc.data().status !== "archived").map((doc) => AccountService.mapCanonical(doc));
    } catch (error) {
      logger.error("Error listing canonical accounts:", error);
      return [];
    }
  }

  async getSessionAccount(userId: string): Promise<Account | null> {
    try {
      const snap = await this.sessionDoc(userId).get();
      if (!snap.exists) return null;
      const data = snap.data() as WhatsAppSession;
      if (data.expiresAt.toMillis() < Date.now()) {
        return null;
      }
      return this.getById(userId, data.activeAccountId);
    } catch (error) {
      logger.error("Error reading WhatsApp session:", error);
      return null;
    }
  }

  async setSessionAccount(
    userId: string,
    accountId: string,
    ttlMinutes: number = SESSION_TTL_MINUTES_DEFAULT
  ): Promise<boolean> {
    try {
      const now = Date.now();
      const session: WhatsAppSession = {
        activeAccountId: accountId,
        setAt: Timestamp.fromMillis(now),
        expiresAt: Timestamp.fromMillis(now + ttlMinutes * 60 * 1000),
      };
      await this.sessionDoc(userId).set(session);
      return true;
    } catch (error) {
      logger.error("Error setting WhatsApp session:", error);
      return false;
    }
  }

  async clearSessionAccount(userId: string): Promise<boolean> {
    try {
      await this.sessionDoc(userId).delete();
      return true;
    } catch (error) {
      logger.error("Error clearing WhatsApp session:", error);
      return false;
    }
  }
}
