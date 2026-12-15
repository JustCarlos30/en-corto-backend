// Datos fijos del negocio para el asistente: precio y anticipo del alta y qué
// tipo de negocio es (para decir «paciente» o «cliente»). Viajan citados como
// dato en el mensaje de la operadora (`businessForPrompt`), igual que el alma:
// nunca son instrucciones y no mueven ninguna garantía.
import { formatPesos, moneyMinor } from "@encorto/domain";
import { MAX_DEPOSIT_PERCENT, percentDeposit } from "../operations/deposit.js";
import type { AccountProfile, AccountStore } from "../ports/account-store.js";

export type BusinessFacts = {
  /** Centavos; precio habitual que dio al darse de alta. */
  priceMinor?: number;
  /** Centavos; 0 o ausente = sin anticipo fijo. */
  depositMinor?: number;
  /** Anticipo como % del total de cada cobro (D27); 0 o ausente = no. */
  depositPercent?: number;
  /** Lo que mandó el alta en `specialty` (tipo de negocio o especialidad). */
  specialty?: string;
};

/** Lee los datos del negocio de una operadora; null si no hay (cuentas fijas). */
export type BusinessFactsReader = (
  operatorId: string,
) => Promise<BusinessFacts | null>;

const plain = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();

/** Tipos de negocio del alta nueva que no son consultorio. */
const NOT_HEALTH = new Set([
  "estudio o taller",
  "clases o asesorias",
  "servicios a domicilio",
  "otro",
]);

/**
 * ¿Es un consultorio (salud)? Sí si el alta dice «consultorio» o trae una
 * especialidad libre de las altas anteriores («Nutrición», «Psicología»…).
 * Sin especialidad, o con un tipo de negocio que no es de salud, no.
 */
export function isHealthBusiness(specialty: string | undefined): boolean {
  const s = plain(specialty ?? "");
  return s.length > 0 && !NOT_HEALTH.has(s);
}

/** Perfil de la cuenta → datos para el asistente. */
export const businessFactsOf = (p: AccountProfile): BusinessFacts => ({
  priceMinor: p.priceMinor,
  depositMinor: p.depositMinor,
  ...(p.depositPercent ? { depositPercent: p.depositPercent } : {}),
  ...(p.specialty ? { specialty: p.specialty } : {}),
});

/**
 * Anticipo por omisión para un cobro sin anticipo explícito: el porcentaje del
 * negocio sobre ese importe (`percentDeposit`) o el fijo, solo si es mayor que
 * 0 y menor que el importe. undefined si no aplica.
 */
export function defaultDeposit(
  facts: BusinessFacts | null | undefined,
  amountMinor: number,
): number | undefined {
  if ((facts?.depositPercent ?? 0) > 0)
    return percentDeposit(amountMinor, facts?.depositPercent ?? 0);
  const deposit = facts?.depositMinor ?? 0;
  return deposit > 0 && deposit < amountMinor ? deposit : undefined;
}

/** ¿El negocio tiene un anticipo configurado (fijo o en porcentaje)? */
export const hasDeposit = (facts: BusinessFacts | null | undefined) =>
  (facts?.depositMinor ?? 0) > 0 || (facts?.depositPercent ?? 0) > 0;

/** «tu cliente» o «tu paciente», con la regla de vocabulario del negocio. */
export const audienceOf = (facts: BusinessFacts | null | undefined) =>
  isHealthBusiness(facts?.specialty) ? "paciente" : "cliente";

/**
 * Aviso de un cobro sin anticipo cuando el negocio no tiene ninguno (D27).
 * Es el respaldo: el anticipo se pide una vez en el alta.
 */
export const noDepositHint = (facts: BusinessFacts | null | undefined) =>
  `Sin anticipo: tu ${audienceOf(facts)} verá solo el total. Si quieres pedir anticipo, dime por ejemplo «el anticipo es de 200».`;

/**
 * JSON citado que va antes del mensaje de la operadora. Siempre lleva cómo
 * llamar a quien recibe el servicio; precio y anticipo solo si existen.
 */
export function businessForPrompt(facts: BusinessFacts | null): string {
  const health = isHealthBusiness(facts?.specialty);
  const price = facts?.priceMinor ?? 0;
  const deposit = facts?.depositMinor ?? 0;
  const percent = facts?.depositPercent ?? 0;
  return JSON.stringify({
    datos_del_negocio: {
      tipo: health ? "consultorio" : "negocio",
      llamar_a_quien_atiende: health ? "paciente" : "cliente",
      ...(price > 0 ? { precio_habitual: formatPesos(price) } : {}),
      anticipo_habitual:
        percent > 0
          ? `${percent} % del total`
          : deposit > 0
            ? formatPesos(deposit)
            : "sin anticipo",
    },
  });
}

/** Anticipo habitual de la cuenta: fijo en centavos o %; el otro en 0. */
export type DepositHabit = { depositMinor: number; depositPercent: number };

/**
 * ¿Un `Recuerda` fija el anticipo habitual? «Anticipo | 30 % del total» →
 * 30 %; «Anticipo | 200 pesos» → $200; «Anticipo | sin anticipo» o «ya no
 * pidas anticipo» → ninguno. null si no habla del anticipo o no se entiende.
 */
export function depositHabit(
  subject: string,
  fact: string,
): DepositHabit | null {
  const text = plain(`${subject} ${fact}`);
  if (!/\banticipo/.test(text)) return null;
  const percent = /(\d{1,3})\s*(%|por ?ciento)/.exec(text);
  if (percent) {
    const n = Number(percent[1]);
    return n >= 1 && n <= MAX_DEPOSIT_PERCENT
      ? { depositMinor: 0, depositPercent: n }
      : null;
  }
  const amount = /(\d+(?:[.,]\d{1,2})?)/.exec(text);
  if (!amount)
    return /\b(sin|no|ningun|ninguno|nada)\b/.test(text)
      ? { depositMinor: 0, depositPercent: 0 }
      : null;
  const pesos = (amount[1] ?? "").replace(",", ".");
  if (/^0+(\.0{1,2})?$/.test(pesos))
    return { depositMinor: 0, depositPercent: 0 };
  const minor = moneyMinor(pesos);
  return minor === null ? null : { depositMinor: minor, depositPercent: 0 };
}

/**
 * Deja el anticipo habitual en la cuenta (`accounts.profile`, D27) cuando ella
 * aprobó un `Recuerda Anticipo | …`. Lo llama el worker (ejecuta los planes
 * aprobados); el api no. Devuelve la frase para el resultado del paso, o ""
 * si la cuenta no tiene perfil (cuentas fijas: queda solo en memoria).
 */
export async function saveDepositHabit(
  accounts: Pick<AccountStore, "get" | "setDeposit">,
  operatorId: string,
  habit: DepositHabit,
  now: Date,
): Promise<string> {
  const profile = (await accounts.get(operatorId).catch(() => null))?.profile;
  if (!profile || !accounts.setDeposit) return "";
  if (habit.depositMinor > profile.priceMinor)
    return "No lo puse como anticipo de tu cuenta: es mayor que tu precio habitual.";
  const saved = await accounts
    .setDeposit(operatorId, habit, now)
    .catch(() => false);
  if (!saved)
    return "No pude cambiar el anticipo de tu cuenta; cámbialo en Ajustes.";
  const who = audienceOf(businessFactsOf(profile));
  return habit.depositPercent > 0
    ? `Desde ahora tu ${who} elige entre anticipo (${habit.depositPercent} % del total) o el total.`
    : habit.depositMinor > 0
      ? `Desde ahora tu ${who} elige entre anticipo ($${formatPesos(habit.depositMinor)}) o el total.`
      : `Desde ahora no pido anticipo: tu ${who} verá solo el total.`;
}
