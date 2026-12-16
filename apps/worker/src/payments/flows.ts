import {
  type Charge,
  type ChatAgent,
  type ChatTask,
  calendarConfirmedText,
  deliverCodiNotices,
  deliverPendingOffers,
  deliverUnconfirmedAlerts,
  executeAssistantOperation,
  executeOperation,
  freeSlots,
  handlePatientMessage,
  markInboundRead,
  moveAppointment,
  moveByOperator,
  offerToPatient,
  type PatientFlowDeps,
  type PatientInboxMessage,
  type PatientPurpose,
  type PatientReadReceipt,
  placeMovedEvent,
  publishExpiredPlans,
  publishLatestPlanUpdated,
  recordConversation,
  releaseStaleMoves,
  runChargeRequests,
  runPaymentMaintenance,
  runQueuedPlan,
  sendConfirmation,
  sendPatientMessage,
  sendPaymentReminder,
  sendReceipt,
  skippedLogLine,
  syncConfirmedEvents,
} from "@encorto/application";
import { createInterpreter } from "./interpret.js";
import type { PaymentPorts } from "./ports.js";

// Tareas de pagos del worker: operaciones del chat y mantenimiento periódico.
export function createPaymentFlows(ports: PaymentPorts) {
  const { store, gateway, now, simulated, assistant, connections } = ports;
  const interpret = createInterpreter(ports);
  // Un aviso al paciente que no salió (ventana cerrada y sin plantilla): una
  // línea sin datos personales; el detalle lo ve la operadora en la app.
  const skipped = (purpose: PatientPurpose) =>
    ports.log?.(`patient-skip ${purpose}`, skippedLogLine(purpose));
  // Cómo saldrán los recordatorios de pago que programe la operadora.
  const reminderDelivery = simulated
    ? undefined
    : ports.reminderTemplate
      ? ("template" as const)
      : ports.patients && ports.patientWindow
        ? ("window" as const)
        : ("none" as const);
  const day = (d: Date) =>
    new Date(d.getTime() - 6 * 3_600_000).toISOString().slice(0, 10);
  // Flujo de cita: solo si está activado y hay cómo escribirle al paciente.
  const patient: PatientFlowDeps | undefined = ports.patients
    ? {
        store,
        gateway,
        send: ports.patients.send,
        now,
        simulated,
        clinic: ports.patients.clinic,
        // Ventana de 24 h: mensajes libres por iniciativa del consultorio.
        ...(ports.patientWindow ? { window: ports.patientWindow } : {}),
        skipped,
        // D41: tope de la demo para las plantillas al paciente.
        ...(ports.demoBudget ? { templates: ports.demoBudget } : {}),
        ...(ports.events
          ? {
              // `patient.alert` para la app: solo el cobro, el tipo y el plan.
              alert: async (charge: Charge, kind, planId) => {
                if (!ports.events) return;
                await ports.events.outbox.publish(
                  {
                    businessId: ports.events.businessId,
                    operatorId: charge.operatorId,
                    type: "patient.alert",
                    data: {
                      chargeId: charge.id,
                      kind,
                      ...(planId ? { planId } : {}),
                    },
                  },
                  now(),
                );
              },
            }
          : {}),
        ...(connections
          ? {
              slots: async (_charge: Charge) => {
                const from = now();
                const busy = await connections.busy(
                  day(new Date(from.getTime() + 24 * 3_600_000)),
                  day(new Date(from.getTime() + 7 * 24 * 3_600_000)),
                );
                return busy ? freeSlots(busy, from) : [];
              },
            }
          : {}),
        ...(assistant
          ? {
              proposeMove: async (charge: Charge, at: string) => {
                const created = now();
                const planId = `${charge.id}-${created.getTime().toString(36)}`;
                const summary = `Mover la cita de *${charge.patient.alias}* al ${describeWhen(at)} (lo pidió por WhatsApp)`;
                await assistant.savePlan({
                  id: planId,
                  operatorId: charge.operatorId,
                  source: "patient",
                  createdAt: created.toISOString(),
                  // La operadora puede tardar: el cambio espera 2 h su «Sí».
                  expiresAt: new Date(
                    created.getTime() + 2 * 3_600_000,
                  ).toISOString(),
                  steps: [
                    { n: 1, kind: "move", chargeId: charge.id, at, summary },
                  ],
                });
                // La app ve el plan sin recargar (SSE y push).
                await ports.events?.outbox
                  .publish(
                    {
                      businessId: ports.events.businessId,
                      operatorId: charge.operatorId,
                      type: "plan.created",
                      data: {
                        planId,
                        steps: 1,
                        expiresAt: new Date(
                          created.getTime() + 2 * 3_600_000,
                        ).toISOString(),
                      },
                    },
                    created,
                  )
                  .catch(() => undefined);
                // Se aprueba en la app: plan.created ya le avisa.
                return planId;
              },
            }
          : {}),
      }
    : undefined;
  const offer = patient
    ? (charge: Charge) => offerToPatient(patient, charge)
    : undefined;
  // D30: mensaje del equipo en el chat de la app (historial + `chat.message`).
  const say =
    ports.chat && ports.events
      ? async (
          operatorId: string,
          text: string,
          push?: false,
          agent?: ChatAgent,
        ) => {
          const { chat, events } = ports;
          if (!chat || !events) return;
          const at = now();
          const saved = await chat.append(
            {
              businessId: events.businessId,
              operatorId,
              role: "asistente",
              channel: "app",
              text,
              ...(agent ? { agent } : {}),
              at: at.toISOString(),
            },
            at,
          );
          await events.outbox
            .publish(
              {
                businessId: events.businessId,
                operatorId,
                type: "chat.message",
                data: {
                  messageId: saved.id,
                  role: "asistente",
                  ...(push === false ? { push } : {}),
                },
              },
              at,
            )
            .catch(() => undefined);
        }
      : undefined;
  // D30: `patient.alert` con alias y hora para el push «Cita sin confirmar».
  const unconfirmedAlert = async (charge: Charge) => {
    if (!ports.events) return;
    await ports.events.outbox.publish(
      {
        businessId: ports.events.businessId,
        operatorId: charge.operatorId,
        type: "patient.alert",
        data: {
          chargeId: charge.id,
          kind: "appointment_unconfirmed",
          alias: charge.patient.alias,
          appointmentAt: charge.appointmentAt,
        },
      },
      now(),
    );
  };
  // Evento de la cita en el calendario conectado (fecha nueva, 1 h). Su id
  // queda en el cobro para que la confirmación no cree otro (D37).
  const calendar = connections?.calendar;
  const place = calendar?.place?.bind(calendar);
  const agenda = calendar
    ? (charge: Charge, at: string) =>
        place
          ? placeMovedEvent(
              {
                store,
                calendar: {
                  place,
                  createEvent: (e) => calendar.createEvent(e),
                },
                now,
              },
              charge,
              at,
            )
          : calendar.createEvent({
              title: `${charge.patient.alias} · ${charge.concept}`,
              start: at,
              end: new Date(Date.parse(at) + 60 * 60_000).toISOString(),
            })
    : undefined;
  // El paciente pidió otro horario y la operadora dijo que sí.
  const move = patient
    ? (step: { chargeId: string; at: string }) =>
        moveAppointment(
          patient,
          step,
          agenda ? (charge) => agenda(charge, step.at) : undefined,
        )
    : undefined;
  // La operadora mueve una cita por su cuenta (D17). El aviso al paciente
  // sale solo con el flujo de cita activo y dentro de la ventana de 24 h.
  const moveByOperatorStep = (
    step: { chargeId: string; at: string },
    operatorId: string,
  ) =>
    moveByOperator(
      {
        store,
        now,
        simulated,
        ...(ports.patients ? { send: ports.patients.send } : {}),
        ...(ports.patientWindow ? { window: ports.patientWindow } : {}),
        ...(agenda ? { calendar: (c: Charge) => agenda(c, step.at) } : {}),
      },
      step,
      operatorId,
    );
  // Paso `message` aprobado: se revisa todo otra vez y sale como texto libre.
  const sender = ports.patients?.send;
  const inbound = ports.patientWindow;
  const message =
    sender && inbound
      ? (step: { phone: string; alias: string; text: string }) =>
          sendPatientMessage(
            { store, window: inbound, now, send: sender, simulated },
            step,
          )
      : undefined;
  const operation = async (
    task: ChatTask,
    allowed: () => Promise<boolean>,
  ): Promise<string> => {
    if (!task.operation) return "Solicitud inválida.";
    const reply = await executeOperation({
      operation: task.operation,
      task,
      store,
      gateway,
      allowed,
      now,
      simulated,
      interpret: (input) => interpret(input, task, allowed),
      ...(offer ? { offer } : {}),
      ...(reminderDelivery ? { reminderDelivery } : {}),
      ...(ports.canCharge ? { canCharge: ports.canCharge } : {}),
      ...(assistant
        ? {
            assistant: (op) =>
              executeAssistantOperation({
                ...(ports.events && assistant
                  ? {
                      // «Sí»/«No» por WhatsApp: la app ve el cambio sin recargar.
                      planChanged: () =>
                        ports.events
                          ? publishLatestPlanUpdated({
                              assistant,
                              events: ports.events.outbox,
                              businessId: ports.events.businessId,
                              operatorId: task.operatorId,
                              now: now(),
                            })
                          : Promise.resolve(),
                    }
                  : {}),
                operation: op,
                task,
                store,
                assistant,
                gateway,
                allowed,
                now,
                simulated,
                ...(connections?.calendar
                  ? { calendar: connections.calendar }
                  : {}),
                ...(offer ? { offer } : {}),
                ...(reminderDelivery ? { reminderDelivery } : {}),
                ...(ports.canCharge ? { canCharge: ports.canCharge } : {}),
                ...(move ? { move } : {}),
                moveByOperator: moveByOperatorStep,
                ...(message ? { message } : {}),
                ...(ports.setDeposit ? { setDeposit: ports.setDeposit } : {}),
                ...(ports.setUnconfirmedAlert
                  ? { setUnconfirmedAlert: ports.setUnconfirmedAlert }
                  : {}),
                converse: (text) =>
                  interpret({ kind: "proposal", text }, task, allowed),
              }),
          }
        : {}),
      ...(connections
        ? { connections: (op) => connections.handle(op, task, allowed) }
        : {}),
    });
    // Contexto para el siguiente mensaje de la misma sesión (no bloquea).
    if (assistant) await recordConversation(assistant, task, reply, now());
    return reply;
  };
  return {
    operation,
    /** Mensaje de un paciente de este consultorio (flujo de cita). */
    patient: async (message: PatientInboxMessage) =>
      patient ? handlePatientMessage(patient, message) : false,
    /** Mensaje que solo abrió la ventana: leído, sin «escribiendo…» (D28). */
    seen: async (receipt: PatientReadReceipt) =>
      patient ? markInboundRead(patient, receipt) : false,
    maintain: async () => {
      // Planes aprobados desde la app (API v1): mismo runPlanSteps que el
      // «Sí» de WhatsApp. Pocos por ciclo para no frenar el mantenimiento.
      for (let i = 0; assistant && i < 10; i++) {
        const ran = await runQueuedPlan({
          store,
          assistant,
          gateway,
          now,
          simulated,
          hasOperator: ports.hasOperator,
          ...(connections?.calendar ? { calendar: connections.calendar } : {}),
          ...(offer ? { offer } : {}),
          ...(reminderDelivery ? { reminderDelivery } : {}),
          ...(ports.canCharge ? { canCharge: ports.canCharge } : {}),
          ...(move ? { move } : {}),
          moveByOperator: moveByOperatorStep,
          ...(message ? { message } : {}),
          ...(ports.setDeposit ? { setDeposit: ports.setDeposit } : {}),
          ...(ports.setUnconfirmedAlert
            ? { setUnconfirmedAlert: ports.setUnconfirmedAlert }
            : {}),
          ...(ports.chargeUpdated ? { after: ports.chargeUpdated } : {}),
          ...(ports.events
            ? {
                events: ports.events.outbox,
                businessId: ports.events.businessId,
              }
            : {}),
        });
        if (!ran) break;
      }
      // Cancelaciones pedidas desde la app: las ejecuta el worker porque el
      // api no escribe cobros.
      if (ports.chargeRequests)
        await runChargeRequests({
          requests: ports.chargeRequests,
          store,
          ...(ports.events ? { events: ports.events.outbox } : {}),
          businessId: ports.events?.businessId ?? "",
          now,
        });
      // Planes vencidos sin respuesta: `plan.updated` para la app.
      if (assistant && ports.events)
        await publishExpiredPlans({
          assistant,
          events: ports.events.outbox,
          businessId: ports.events.businessId,
          now,
        }).catch(() => undefined);
      await runPaymentMaintenance({
        store,
        gateway,
        now,
        hasOperator: ports.hasOperator,
        simulated,
        ...(ports.events ? { events: ports.events } : {}),
        ...(ports.yaCayoTemplate ? { template: ports.yaCayoTemplate } : {}),
        // D42: El Banco lo deja en el chat. Sin push: `payment.verified` ya sonó.
        ...(say
          ? {
              chat: (charge: Charge, text: string) =>
                say(charge.operatorId, text, false, "banco"),
            }
          : {}),
        // Plantilla aprobada; sin ella, texto libre dentro de la ventana de
        // 24 h; si tampoco, no sale y la operadora recibe el aviso.
        remind: async (charge) => {
          if (simulated) return true;
          return sendPaymentReminder(
            {
              now,
              skipped,
              ...(ports.reminderTemplate
                ? { template: ports.sendReminder }
                : {}),
              ...(ports.patients ? { send: ports.patients.send } : {}),
              ...(ports.patientWindow ? { window: ports.patientWindow } : {}),
              ...(patient?.alert ? { alert: patient.alert } : {}),
              ...(ports.demoBudget ? { templates: ports.demoBudget } : {}),
            },
            charge,
          );
        },
      });
      // D37: cada cita confirmada (pagada o «Sí, confirmo») llega una vez al
      // calendario conectado. Nunca frena el pago ni la confirmación.
      if (connections && place)
        await syncConfirmedEvents({
          store,
          calendar: { connected: connections.calendarConnected, place },
          now,
          ...(ports.log ? { log: ports.log } : {}),
          // La Agenda lo dice en el chat de la app. Sin push: el «¡Ya cayó!»
          // o el aviso de «confirmó» ya sonó.
          ...(say
            ? {
                announce: (c: Charge, tag: "pagada" | "confirmada") =>
                  say(
                    c.operatorId,
                    calendarConfirmedText(c, tag),
                    false,
                    "agenda",
                  ),
              }
            : {}),
        });
      if (!patient) return;
      // Cambios de cita que vencieron o se rechazaron: el cobro sale de
      // `moving` y el paciente sabe que no se hizo.
      await releaseStaleMoves({
        ...patient,
        ...(assistant ? { plans: assistant } : {}),
      }).catch(() => undefined);
      // Invitaciones que no salieron por la ventana cerrada: en cuanto el
      // cliente escribe (o hay plantilla), salen una sola vez (D24).
      await deliverPendingOffers(patient).catch(() => 0);
      // Cobro CoDi por vencer, vencido y su único recordatorio (D29).
      await deliverCodiNotices(patient).catch(() => 0);
      // Cita sin confirmar: la oferta única del aviso y, si está activo, un
      // aviso a ella y un solo recordatorio al cliente por cita (D30).
      if (ports.alertAccounts)
        await deliverUnconfirmedAlerts({
          ...patient,
          accounts: ports.alertAccounts,
          ...(say ? { say } : {}),
          ...(ports.events ? { notify: unconfirmedAlert } : {}),
        }).catch(() => undefined);
      // Comprobante al paciente y recordatorio del día anterior.
      for (const charge of await store.receipts(now()))
        await sendReceipt(patient, charge);
      for (const charge of await store.confirmations(now()))
        await sendConfirmation(patient, charge);
    },
  };
}

const describeWhen = (iso: string) =>
  new Intl.DateTimeFormat("es-MX", {
    timeZone: "America/Mexico_City",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
