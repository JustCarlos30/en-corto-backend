import type { PaymentPorts } from "./ports.js";

// Fecha de operación en la zona de Banxico (AAAA-MM-DD).
function operationDate(datePaid: number) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(datePaid * 1000));
}

// Valida un XML CEP contra un cobro ya conciliado por PEY y lo adjunta como evidencia.
export async function attachCepEvidence(
  ports: Pick<PaymentPorts, "store" | "cep" | "verifyCep">,
  caption: string,
  media: { data: Buffer },
  allowed: () => Promise<boolean>,
): Promise<string> {
  const { store, cep } = ports;
  const id = /^CEP\s+([a-f0-9]{16})$/i.exec(caption.trim())?.[1]?.toLowerCase();
  if (!id || !cep)
    return "Envía XML con pie CEP ID. Falta ID o configuración bancaria del receptor.";
  const charge = await store.get(id);
  const event = await store.evidenceEvent(id);
  const senderBank =
    event?.senderBankCode && cep.bankNames[event.senderBankCode];
  if (
    !charge ||
    charge.status !== "verified" ||
    !event?.trackingKey ||
    !senderBank
  )
    return "Falta pago conciliado, clave de rastreo o banco emisor confirmado por PEY. El archivo no acredita un pago por sí solo.";
  const result = await ports.verifyCep(
    new TextDecoder("utf-8", { fatal: true }).decode(media.data),
    {
      operationDate: operationDate(event.datePaid),
      amountMinor: charge.amountMinor,
      beneficiaryAccount: cep.clabe,
      senderBank,
      receiverBank: cep.bankName,
      receiverBankCode: cep.bankCode,
      trackingKey: event.trackingKey,
    },
  );
  if (result.status !== "verified_evidence")
    return `CEP no adjuntado: ${result.status}. No se modificó el pago.`;
  if (!(await allowed())) return "Sesión vencida; no se adjuntó evidencia.";
  const attached = await store.attachEvidence(id, {
    sha256: result.sha256,
    cdaSha256: result.cdaSha256,
    checkedAt: result.checkedAt,
  });
  return attached === "attached"
    ? "CEP validado y adjunto como evidencia adicional. Conservamos las huellas del documento; el pago ya estaba conciliado con PEY."
    : `CEP no adjuntado: ${attached}.`;
}
