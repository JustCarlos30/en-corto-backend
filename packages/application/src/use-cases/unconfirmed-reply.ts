// Respuestas de la profesional al aviso de citas sin confirmar (D30), sin
// pasar por el modelo: «Sí, avísame», «No por ahora», «avísame 3 horas antes
// si no confirman», «ya no me avises de citas sin confirmar», y a cada aviso
// «recuérdale», «libera el espacio» o «déjala así». Lo que cambia algo sale
// como plan con los pasos de siempre (`Recuerda`, `Recordar`, `Cancelar`) y
// solo se ejecuta con su aprobación; «déjala así» no hace nada.
import type { Charge } from "@encorto/domain";
import type { AccountSettings } from "../ports/account-store.js";
import type { AssistantDeps } from "./assistant-skills.js";
import { appText, stepNumber } from "./conversation.js";
import { appointmentDay, businessDay, businessTime } from "./patient-flow.js";
import { buildPlanSteps, PLAN_MS, planIdFor } from "./plan-from-message.js";
import {
  readHours,
  UNCONFIRMED_DEFAULT_HOURS,
  unconfirmedFact,
} from "./unconfirmed-alerts.js";

export type UnconfirmedIntent =
  | { kind: "setting"; hours: 0 | 1 | 2 | 3 }
  /** Dio un número de horas fuera de 1–3. */
  | { kind: "setting_invalid" }
  | { kind: "choice"; choice: "remind" | "free" | "keep"; name?: string };

const plain = (v: string) =>
  v
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[¡!¿?.,;:«»"()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const FILLER =
  /^(?:(?:si|sale|va|ok|okay|claro|dale|mejor|porfa|por favor)\s+)+/;
const TAIL = /\s+(?:por favor|porfa|gracias)$/;
const TOPIC =
  /\bsin confirmar\b|\bno (?:ha|han|haya|hayan)? ?confirmad|\bno confirma/;
const NEGATION =
  /\bya no\b|\bno (?:me )?avises\b|\bno me avisen\b|\bno quiero (?:que me avises|avisos|el aviso)\b|\bdeja de avisarme\b|\bdejes de avisarme\b|\bdesactiva|\bapaga/;

/**
 * La pregunta del aviso sigue siendo lo último que se le preguntó: un «sí» o
 * un «no» a secas (o solo las horas) la contesta. Pasado esto, un «sí» suelto
 * ya responde a otra cosa y lo lee el modelo.
 */
export const UNCONFIRMED_BARE_REPLY_MS = 15 * 60_000;
const BARE_YES =
  /^(?:(?:si|sip|simon|sale|va|ok|okay|claro|dale|vale|bueno|por favor|porfa|gracias|esta bien|de acuerdo)\s*)+$/;
const BARE_NO =
  /^(?:no|nel|nop|no gracias|mejor no|ahorita no|por ahora no|no por ahora(?: gracias)?|no gracias por ahora)$/;
const BARE_HOURS =
  /^(?:(?:si|va|ok|claro|dale|mejor)\s+)*(?:a\s+)?(?:las\s+)?(\d{1,2}|una?|dos|tres)(?:\s+horas?)?(?:\s+antes)?$/;

const CHOICES: readonly [RegExp, "remind" | "free" | "keep"][] = [
  [
    /^(?:recuerdale|recordarle|recuerdaselo|mandale (?:un |el )?recordatorio)\b/,
    "remind",
  ],
  [
    /^(?:libera(?:r)? (?:el|ese) espacio|liberala|liberalo|liberar|libera|cancelala|cancela(?:r)? (?:la|esa) cita)\b/,
    "free",
  ],
  [/^(?:dejala|dejarla|dejalo|dejarlo)(?: (?:asi|como esta))?\b/, "keep"],
];

/**
 * Lee la respuesta de la profesional. `context`: ya se le ofreció el aviso o
 * ya lo decidió (así «avísame 3 horas antes» se entiende sin repetir «sin
 * confirmar»). `offerOpen`: se le ofreció y aún no contesta («Sí, avísame» y
 * «No por ahora» solo valen entonces). null = no es para este aviso.
 */
export function parseUnconfirmedIntent(
  text: string,
  o: { offerOpen: boolean; context: boolean; offerFresh?: boolean },
): UnconfirmedIntent | null {
  const raw = plain(text);
  if (!raw || raw.length > 120) return null;
  const t = raw.replace(FILLER, "").replace(TAIL, "").trim();
  // Elección ante un aviso: la frase completa, con a lo más un nombre.
  for (const [pattern, choice] of CHOICES) {
    const m = pattern.exec(t);
    if (!m) continue;
    const rest = t
      .slice(m[0].length)
      .trim()
      .replace(/^(?:a|de|con)\s+/, "");
    if (rest.split(" ").filter(Boolean).length > 2) return null;
    return { kind: "choice", choice, ...(rest ? { name: rest } : {}) };
  }
  if (o.offerOpen && /^no(?: gracias)? por ahora(?: gracias)?$/.test(raw))
    return { kind: "setting", hours: 0 };
  const notify = /\bavis/.test(t);
  if (!notify) {
    // Recién preguntado: «Sí», «No» o «3 horas antes» a secas lo contestan.
    if (!o.offerOpen || !o.offerFresh) return null;
    if (BARE_NO.test(raw)) return { kind: "setting", hours: 0 };
    if (BARE_YES.test(raw))
      return { kind: "setting", hours: UNCONFIRMED_DEFAULT_HOURS };
    if (!BARE_HOURS.test(raw)) return null;
    const bare = readHours(/hora/.test(raw) ? raw : `${raw} horas`);
    return bare === 1 || bare === 2 || bare === 3
      ? { kind: "setting", hours: bare }
      : { kind: "setting_invalid" };
  }
  const words = t.split(" ").length;
  if (!TOPIC.test(t) && !(o.context && words <= 7)) return null;
  if (NEGATION.test(t)) return { kind: "setting", hours: 0 };
  const hours = readHours(t);
  if (hours === null)
    return { kind: "setting", hours: UNCONFIRMED_DEFAULT_HOURS };
  return hours === 1 || hours === 2 || hours === 3
    ? { kind: "setting", hours }
    : { kind: "setting_invalid" };
}

export type UnconfirmedReplyDeps = Pick<
  AssistantDeps,
  "task" | "store" | "assistant" | "allowed" | "now" | "simulated"
> & {
  /** Ajustes de la cuenta (D30); sin ellos solo se entienden frases explícitas. */
  settings?: (operatorId: string) => Promise<AccountSettings | null>;
};

/** Citas de ella que ya avisamos y siguen sin confirmar (hoy o mañana). */
async function alerted(d: UnconfirmedReplyDeps): Promise<Charge[]> {
  const now = d.now();
  const rows = await d.store
    .list({
      from: businessDay(new Date(now.getTime() - 86_400_000)),
      to: businessDay(new Date(now.getTime() + 2 * 86_400_000)),
      limit: 100,
    })
    .catch(() => []);
  return rows
    .filter(
      (c) =>
        c.operatorId === d.task.operatorId &&
        c.status === "offered" &&
        c.flow?.step === "offer" &&
        c.attendance !== "cancelled" &&
        c.flow.unconfirmed?.appointmentAt === c.appointmentAt &&
        Date.parse(c.appointmentAt) > now.getTime(),
    )
    .sort((a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt));
}

/** ISO sin milisegundos (lo que acepta `Recordar ID | fecha`). */
const isoSeconds = (ms: number) =>
  `${new Date(ms).toISOString().slice(0, 19)}Z`;

const when = (c: Charge, now: Date) =>
  appointmentDay(c.appointmentAt, now) === "today"
    ? `de hoy a las ${businessTime(c.appointmentAt)}`
    : `de las ${businessTime(c.appointmentAt)}`;

/** Guarda el plan y arma el texto del chat (tarjeta + lista, como siempre). */
async function proposePlan(
  d: UnconfirmedReplyDeps,
  raw: string[],
  reply: string,
): Promise<string> {
  const draft = await buildPlanSteps(
    { ...d, origin: "text", calendar: false },
    raw,
  );
  if (draft.steps.length === 0)
    return appText(
      `No pude prepararlo: ${draft.rejected[0]?.reason ?? "ya no aplica"}.`,
    );
  if (!(await d.allowed())) return "Sesión vencida; no se guardó el plan.";
  const now = d.now();
  await d.assistant.savePlan({
    id: planIdFor(d.task.id),
    operatorId: d.task.operatorId,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PLAN_MS).toISOString(),
    steps: draft.steps,
    source: "assistant",
  });
  return appText(
    `${d.simulated ? "SIMULACIÓN. " : ""}${reply}\n\n${draft.steps
      .map((s) => `${stepNumber(s.n)} ${s.summary}`)
      .join("\n")}`,
  );
}

/**
 * Camino determinista (antes del modelo) para el aviso de citas sin
 * confirmar. null = no es una respuesta a este aviso: sigue el planner.
 */
export async function unconfirmedQuickReply(
  d: UnconfirmedReplyDeps,
  text: string,
): Promise<string | null> {
  const settings = d.settings
    ? await d.settings(d.task.operatorId).catch(() => null)
    : null;
  const offerOpen = Boolean(
    settings?.unconfirmedOfferAt &&
      settings.unconfirmedAlertHours === undefined,
  );
  const context = offerOpen || settings?.unconfirmedAlertHours !== undefined;
  const offeredAt = Date.parse(settings?.unconfirmedOfferAt ?? "");
  const offerFresh =
    offerOpen && d.now().getTime() - offeredAt <= UNCONFIRMED_BARE_REPLY_MS;
  const intent = parseUnconfirmedIntent(text, {
    offerOpen,
    context,
    offerFresh,
  });
  if (!intent) return null;
  if (!(await d.allowed())) return "Sesión vencida. Escribe Entrar.";
  if (intent.kind === "setting_invalid")
    return "Puedo avisarte 1, 2 o 3 horas antes. ¿Cuántas prefieres?";
  if (intent.kind === "setting")
    return proposePlan(
      d,
      [`Recuerda Citas sin confirmar | ${unconfirmedFact(intent.hours)}`],
      intent.hours === 0
        ? "Va, no te aviso de citas sin confirmar. Si cambias de opinión, dime «avísame 2 horas antes si no confirman»."
        : `Va. Cuando una cita siga sin confirmar ${intent.hours} ${intent.hours === 1 ? "hora" : "horas"} antes, te aviso para que decidas si le recuerdo, liberas el espacio o la dejas así.`,
    );
  // Elección ante un aviso: solo si hay citas avisadas; si no, decide el modelo.
  const now = d.now();
  const pending = await alerted(d);
  const name = intent.name;
  const matches = name
    ? pending.filter((c) =>
        plain(c.patient.alias)
          .split(" ")
          .some((w) => w.startsWith(name.split(" ")[0] ?? name)),
      )
    : pending;
  if (matches.length === 0) return null;
  if (matches.length > 1)
    return `¿De quién? Siguen sin confirmar ${matches
      .map((c) => `${c.patient.alias} (${businessTime(c.appointmentAt)})`)
      .join(
        ", ",
      )}. Dime por ejemplo «recuérdale a ${matches[0]?.patient.alias.split(" ")[0]}».`;
  const [c] = matches as [Charge];
  if (intent.choice === "keep")
    return `Va, dejo así la cita de ${c.patient.alias} ${when(c, now)}. No le mando nada más.`;
  if (intent.choice === "remind")
    return proposePlan(
      d,
      [`Recordar ${c.id} | ${isoSeconds(now.getTime() + 60_000)}`],
      `Va: le reenvío a ${c.patient.alias} la invitación de su cita ${when(c, now)} para que confirme.`,
    );
  return proposePlan(
    d,
    [`Cancelar ${c.id}`],
    `Va: cancelo el cobro de ${c.patient.alias} y su cita ${when(c, now)} queda libre. No le aviso por WhatsApp; avísale tú si hace falta. Si la tenías en tu calendario, bórrala tú: no puedo quitarla por ti.`,
  );
}
