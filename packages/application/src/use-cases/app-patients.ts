// API v1: pacientes del consultorio con id opaco (nunca el teléfono en URLs).
// Las altas usan la misma validación que el panel (`panelPatient`) y el
// consentimiento lo declara la operadora al guardar.
import type { Charge, Patient } from "@encorto/domain";
import type {
  DirectoryPatient,
  PatientDirectory,
} from "../ports/patient-directory.js";
import { PANEL_IMPORT_LIMIT, type PanelStore, panelPatient } from "./panel.js";

/** Cobros que acompañan el detalle de un paciente. */
export const APP_PATIENT_CHARGES = 50;
export const APP_PATIENT_QUERY_MAX = 80;

/** Id opaco de paciente: ObjectId en hex. */
export const isPatientId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/.test(value);

export const appPatient = (p: DirectoryPatient) => ({
  id: p.id,
  alias: p.alias,
  phone: p.phone,
  consent: p.consent,
  reminders: p.reminders,
});

/** Cobro en la forma del contrato v1 (`Charge`). */
export function appCharge(c: Charge, patientId: string) {
  return {
    id: c.id,
    patient: {
      id: patientId,
      alias: c.patient.alias,
      phoneLast4: c.patient.phone.slice(-4),
    },
    amountMinor: c.amountMinor,
    ...(c.totalMinor !== undefined ? { totalMinor: c.totalMinor } : {}),
    ...(c.depositMinor !== undefined ? { depositMinor: c.depositMinor } : {}),
    concept: c.concept,
    appointmentAt: c.appointmentAt,
    status: c.status,
    attendance: c.attendance,
    ...(c.payMethod ? { payMethod: c.payMethod } : {}),
    createdAt: c.createdAt,
    ...(c.approvedAt ? { approvedAt: c.approvedAt } : {}),
    ...(c.expiresAt ? { expiresAt: c.expiresAt } : {}),
    // «¡Ya cayó!» solo con el cobro conciliado con pey.
    ...(c.status === "verified" && c.verifiedAt
      ? { verifiedAt: c.verifiedAt }
      : {}),
  };
}

/** Página de pacientes; "invalid" si `q` o el cursor no sirven. */
export async function listAppPatients(
  directory: PatientDirectory,
  options: { q: string | null; cursor: string | null; limit: number },
) {
  const q = options.q?.trim() ?? "";
  if (q.length > APP_PATIENT_QUERY_MAX) return "invalid" as const;
  if (options.cursor !== null && !isPatientId(options.cursor))
    return "invalid" as const;
  const page = await directory.page({
    ...(q ? { q } : {}),
    ...(options.cursor ? { after: options.cursor } : {}),
    limit: options.limit,
  });
  if (!page) return "invalid" as const;
  return { items: page.items.map(appPatient), nextCursor: page.next };
}

/** Paciente con sus últimos cobros y conteos; null si no es de este consultorio. */
export async function appPatientDetail(
  directory: PatientDirectory,
  id: string,
) {
  if (!isPatientId(id)) return null;
  const patient = await directory.byId(id);
  if (!patient) return null;
  const history = await directory.history(patient.phone, APP_PATIENT_CHARGES);
  return {
    ...appPatient(patient),
    charges: history.charges
      .slice(0, APP_PATIENT_CHARGES)
      .map((c) => appCharge(c, patient.id)),
    stats: {
      verifiedPayments: history.verifiedPayments,
      missed: history.missed,
    },
  };
}

const INPUT_KEYS = new Set(["alias", "phone", "consent"]);

/**
 * Alta de pacientes desde la app: misma validación por fila que el panel y,
 * como en el panel, si una fila falla no se guarda ninguna. Los repetidos
 * dentro de la lista se ignoran (gana el primero) y se cuentan en `skipped`.
 * Un paciente ya registrado se actualiza con lo que declara la operadora
 * (igual que corregir en el panel): tras una BAJA, solo ella reactiva el
 * permiso, y queda registrado quién y cuándo.
 */
export async function importAppPatients(
  store: Pick<PanelStore, "savePatient">,
  operatorId: string,
  body: Record<string, unknown>,
  now: Date,
): Promise<{ saved: number; skipped: number } | { error: string }> {
  const keys = Object.keys(body);
  const rows = body.patients;
  if (keys.length !== 1 || !Array.isArray(rows))
    return { error: "Manda la lista de pacientes." };
  if (rows.length === 0 || rows.length > PANEL_IMPORT_LIMIT)
    return { error: `Entre 1 y ${PANEL_IMPORT_LIMIT} pacientes.` };
  const patients: Patient[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const [i, raw] of rows.entries()) {
    if (
      raw &&
      typeof raw === "object" &&
      Object.keys(raw).some((k) => !INPUT_KEYS.has(k))
    )
      return { error: `Fila ${i + 1}: campo no permitido.` };
    const p = panelPatient(raw);
    if (typeof p === "string") return { error: `Fila ${i + 1}: ${p}.` };
    if (seen.has(p.phone)) {
      skipped++;
      continue;
    }
    seen.add(p.phone);
    patients.push(p);
  }
  for (const p of patients) await store.savePatient(p, operatorId, now);
  return { saved: patients.length, skipped };
}
