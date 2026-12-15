import {
  processNextOperatorCommand,
  type TemplateSender,
  type TestMode,
  type TestReplyStore,
} from "@encorto/application";

type CommandDeps = Parameters<typeof processNextOperatorCommand>[0];

// Atiende el siguiente comando de operador recibido por WhatsApp.
export function createOperatorChatTask(deps: {
  chat: CommandDeps["chat"];
  operation?: CommandDeps["operation"];
  mode: TestMode;
  templates: CommandDeps["templates"];
  claimTemplate: CommandDeps["claimTemplate"];
  sender: TemplateSender | null;
  usage: CommandDeps["usage"];
  hasOperator: (id: string) => boolean;
  reply: CommandDeps["reply"];
  typing?: CommandDeps["typing"];
  prospect?: CommandDeps["prospect"];
  webLogin?: CommandDeps["webLogin"];
  /** OPERATOR_WHATSAPP=pointer: solo «la app está en…», una vez por ventana. */
  pointer?: CommandDeps["pointer"];
  // Última respuesta del paciente de prueba, si hay destinatario configurado.
  patientReplies?: {
    store: TestReplyStore;
    scope: Parameters<TestReplyStore["latest"]>[0];
  };
}): () => Promise<boolean> {
  const {
    patientReplies,
    operation,
    typing,
    prospect,
    webLogin,
    pointer,
    ...rest
  } = deps;
  return () =>
    processNextOperatorCommand({
      ...rest,
      ...(operation ? { operation } : {}),
      ...(typing ? { typing } : {}),
      ...(prospect ? { prospect } : {}),
      ...(webLogin ? { webLogin } : {}),
      ...(pointer ? { pointer } : {}),
      hasPatient: deps.mode === "preview" || Boolean(deps.sender),
      latestReply: () =>
        patientReplies
          ? patientReplies.store.latest(patientReplies.scope)
          : Promise.resolve(null),
      now: () => new Date(),
    });
}
