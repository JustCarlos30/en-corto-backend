// Datos fijos del negocio para el asistente: precio y anticipo del alta y qué
// tipo de negocio es (para decir «paciente» o «cliente»). Viajan citados como
// dato en el mensaje de la operadora (`businessForPrompt`), igual que el alma:
// nunca son instrucciones y no mueven ninguna garantía.
import { formatPesos } from "@encorto/domain";
import type { AccountProfile } from "../ports/account-store.js";

export type BusinessFacts = {
  /** Centavos; precio habitual que dio al darse de alta. */
  priceMinor?: number;
  /** Centavos; 0 o ausente = sin anticipo configurado. */
  depositMinor?: number;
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
  ...(p.specialty ? { specialty: p.specialty } : {}),
});

/**
 * Anticipo por omisión para un cobro sin anticipo explícito: el del negocio,
 * solo si es mayor que 0 y menor que el importe. undefined si no aplica.
 */
export function defaultDeposit(
  facts: BusinessFacts | null | undefined,
  amountMinor: number,
): number | undefined {
  const deposit = facts?.depositMinor ?? 0;
  return deposit > 0 && deposit < amountMinor ? deposit : undefined;
}

/**
 * JSON citado que va antes del mensaje de la operadora. Siempre lleva cómo
 * llamar a quien recibe el servicio; precio y anticipo solo si existen.
 */
export function businessForPrompt(facts: BusinessFacts | null): string {
  const health = isHealthBusiness(facts?.specialty);
  const price = facts?.priceMinor ?? 0;
  const deposit = facts?.depositMinor ?? 0;
  return JSON.stringify({
    datos_del_negocio: {
      tipo: health ? "consultorio" : "negocio",
      llamar_a_quien_atiende: health ? "paciente" : "cliente",
      ...(price > 0 ? { precio_habitual: formatPesos(price) } : {}),
      anticipo_habitual: deposit > 0 ? formatPesos(deposit) : "sin anticipo",
    },
  });
}
