import { createCepVerifier } from "@yacayo/adapter-cep";
import {
  createKapsoTemplateSender,
  createMediaDownloader,
} from "@yacayo/adapter-kapso";
import { createProposalInterpreter } from "@yacayo/adapter-llm";
import { createPeyGateway, createPreviewPeyGateway } from "@yacayo/adapter-pey";
import {
  type ChatTask,
  type PaymentStore,
  executeOperation,
  runPaymentMaintenance,
} from "@yacayo/application";
import type { readWorkerConfig } from "@yacayo/config";

export function createPaymentFlows(
  cfg: ReturnType<typeof readWorkerConfig>,
  store: PaymentStore,
  reply: (operatorId: string, id: string, text: string) => Promise<void>,
  hasOperator: (id: string) => boolean,
) {
  const config = cfg.payments;
  const business = cfg.business;
  if (!config || !business) throw new Error("Payments configuration required");
  const kapsoApiKey = "apiKey" in business ? business.apiKey : "";
  const gateway =
    cfg.mode === "live" ? createPeyGateway(config) : createPreviewPeyGateway();
  const llm = config.llm && createProposalInterpreter(config.llm);
  const download = createMediaDownloader({
    apiKey: kapsoApiKey,
    phoneNumberId: business.phoneNumberId,
    hosts: config.mediaHosts,
  });
  const verifyCep = createCepVerifier();
  const now = () => new Date();
  const simulated = cfg.mode === "preview";
  const operation = async (
    task: ChatTask,
    allowed: () => Promise<boolean>,
  ): Promise<string> => {
    if (!task.operation) return "Solicitud inválida.";
    if (
      task.operation.kind === "remind" &&
      !simulated &&
      !config.reminderTemplate
    )
      return "Configura primero una plantilla aprobada de recordatorio en Kapso.";
    return executeOperation({
      operation: task.operation,
      task,
      store,
      gateway,
      allowed,
      now,
      simulated,
      interpret: async (input) => {
        if (!(await allowed())) return "Sesión vencida. Escribe Entrar.";
        // Preview never sends patient media or text to an external AI/provider.
        if (simulated)
          return "SIMULACIÓN: usa Cobrar para probar propuestas. Audio, imágenes y CEP externos se habilitan en live.";
        try {
          let text = input.kind === "proposal" ? input.text : input.caption;
          let image: { data: Buffer; mime: string } | undefined;
          if (input.kind === "media") {
            const media = await download(input.mediaId, input.mediaType);
            if (input.mediaType === "document") {
              const id = /^CEP\s+([a-f0-9]{16})$/i
                .exec(input.caption.trim())?.[1]
                ?.toLowerCase();
              if (!id || !config.cep)
                return "Envía XML con pie CEP ID. Falta ID o configuración bancaria del receptor.";
              const charge = await store.get(id);
              const event = await store.evidenceEvent(id);
              const senderBank =
                event?.senderBankCode &&
                config.cep.bankNames[event.senderBankCode];
              if (
                !charge ||
                charge.status !== "verified" ||
                !event?.trackingKey ||
                !senderBank
              )
                return "Falta pago conciliado, clave de rastreo o banco emisor confirmado por PEY. El archivo no acredita un pago por sí solo.";
              const date = new Intl.DateTimeFormat("en-CA", {
                timeZone: "America/Mexico_City",
                year: "numeric",
                month: "2-digit",
                day: "2-digit",
              }).format(new Date(event.datePaid * 1000));
              const result = await verifyCep(
                new TextDecoder("utf-8", { fatal: true }).decode(media.data),
                {
                  operationDate: date,
                  amountMinor: charge.amountMinor,
                  beneficiaryAccount: config.cep.clabe,
                  senderBank,
                  receiverBank: config.cep.bankName,
                  receiverBankCode: config.cep.bankCode,
                  trackingKey: event.trackingKey,
                },
              );
              if (result.status !== "verified_evidence")
                return `CEP no adjuntado: ${result.status}. No se modificó el pago.`;
              if (!(await allowed()))
                return "Sesión vencida; no se adjuntó evidencia.";
              const attached = await store.attachEvidence(id, {
                sha256: result.sha256,
                cdaSha256: result.cdaSha256,
                checkedAt: result.checkedAt,
              });
              return attached === "attached"
                ? "CEP validado y adjunto como evidencia adicional. Conservamos las huellas del documento; el pago ya estaba conciliado con PEY."
                : `CEP no adjuntado: ${attached}.`;
            }
            if (!llm)
              return "Falta configurar el intérprete. Usa Cobrar con datos completos.";
            if (input.mediaType === "audio")
              text = await llm.transcribe(media.data, media.mime);
            else image = media;
          }
          if (!llm)
            return "Falta configurar el intérprete. Usa Cobrar con datos completos.";
          const proposal = await llm.propose(text, now(), image);
          if (!proposal)
            return "No preparé cobros. Si es una captura de transferencia: no cuenta como pago verificado; solo PEY o un CEP de Banxico lo confirman. Para cobrar envía Cobrar Nombre | importe | fecha ISO con zona | concepto.";
          return executeOperation({
            operation: proposal,
            task,
            store,
            gateway,
            allowed,
            now,
            simulated,
          });
        } catch {
          return "No pude interpretar o validar el archivo. Usa los comandos de Ayuda; no se envió ningún cobro.";
        }
      },
    });
  };
  return {
    operation,
    maintain: () =>
      runPaymentMaintenance({
        store,
        gateway,
        now,
        hasOperator,
        notify: reply,
        simulated,
        remind: async (phone) => {
          if (simulated) return true;
          if (!config.reminderTemplate || !kapsoApiKey) return false;
          const sender = createKapsoTemplateSender({
            apiKey: kapsoApiKey,
            phoneNumberId: business.phoneNumberId,
            recipient: `52${phone}`,
            language: config.templateLanguage,
            names: {
              recordatorio: config.reminderTemplate,
              confirmacion: config.reminderTemplate,
            },
          });
          return (await sender.send("recordatorio")).status === "accepted";
        },
      }),
  };
}
