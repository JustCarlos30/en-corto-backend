import {
  CALENDAR_EVENT_ATTEMPTS,
  CALENDAR_EVENT_RETRY_MS,
  CALENDAR_PAST_MS,
  CALENDAR_RECENT_MS,
  type PaymentStore,
} from "@encorto/application";
import type { Filter } from "mongodb";
import { type ChargeDoc, options } from "./documents.js";
import type { PaymentContext } from "./indexes.js";

// D37: evento de la cita confirmada en el calendario conectado. Se reclama en
// el cobro (`calendar.state: "claimed"`) antes de llamar a Google, como los
// demás efectos de una sola vez, y se cierra con el id que devolvió.

/** Pagada, o `offered` con «Sí, confirmo» (modo solo asistencia). */
const confirmed = {
  attendance: { $ne: "cancelled" },
  $or: [{ status: "verified" }, { status: "offered", "flow.confirmed": "yes" }],
};

/** Sin evento, o con un intento fallido para esta hora que ya puede repetirse. */
const open = (appointmentAt: string | { $exists: true }, now: Date) => [
  { calendar: { $exists: false } },
  {
    "calendar.state": "failed",
    "calendar.appointmentAt": appointmentAt,
    "calendar.attempts": { $lt: CALENDAR_EVENT_ATTEMPTS },
    "calendar.at": {
      $lte: new Date(now.getTime() - CALENDAR_EVENT_RETRY_MS).toISOString(),
    },
  },
];

export function calendarOperations({
  scope,
  charges,
  key,
}: PaymentContext): Pick<
  PaymentStore,
  "calendarDue" | "claimCalendarEvent" | "finishCalendarEvent"
> {
  return {
    async calendarDue(now) {
      const since = new Date(now.getTime() - CALENDAR_RECENT_MS).toISOString();
      const rows = await charges
        .find({
          ...scope,
          attendance: { $ne: "cancelled" },
          $and: [
            {
              $or: [
                { status: "verified", verifiedAt: { $gte: since } },
                {
                  status: "offered",
                  "flow.confirmed": "yes",
                  "flow.updatedAt": { $gte: since },
                },
              ],
            },
            { $or: open({ $exists: true }, now) },
          ],
        })
        .limit(200)
        .toArray();
      // appointmentAt guarda la zona que escribió la operadora: se compara
      // como instante, no como texto.
      const from = now.getTime() - CALENDAR_PAST_MS;
      return rows
        .filter(
          (c) =>
            Date.parse(c.appointmentAt) >= from &&
            (!c.calendar || c.calendar.appointmentAt === c.appointmentAt),
        )
        .sort(
          (a, b) => Date.parse(a.appointmentAt) - Date.parse(b.appointmentAt),
        )
        .slice(0, 10);
    },
    async claimCalendarEvent(id, appointmentAt, now, claim) {
      const moved = claim?.moved === true;
      const filter: Filter<ChargeDoc> = {
        _id: key(id),
        ...scope,
        appointmentAt,
        status: { $ne: "cancelled" },
        $and: [
          ...(moved ? [] : [confirmed]),
          {
            $or: [
              ...open(appointmentAt, now),
              ...(moved
                ? [{ "calendar.appointmentAt": { $ne: appointmentAt } }]
                : []),
            ],
          },
        ],
      } as Filter<ChargeDoc>;
      // Pipeline: los intentos siguen contando para la misma hora y vuelven
      // a 1 si la cita cambió de hora.
      const result = await charges.updateOne(
        filter,
        [
          {
            $set: {
              calendar: {
                state: "claimed",
                appointmentAt: { $literal: appointmentAt },
                at: { $literal: now.toISOString() },
                attempts: {
                  $cond: [
                    {
                      $eq: [
                        "$calendar.appointmentAt",
                        { $literal: appointmentAt },
                      ],
                    },
                    { $add: [{ $ifNull: ["$calendar.attempts", 0] }, 1] },
                    1,
                  ],
                },
              },
            },
          },
        ],
        options,
      );
      return result.modifiedCount === 1;
    },
    async finishCalendarEvent(id, result, now) {
      const set: Record<string, unknown> = {
        "calendar.state": result.state,
        "calendar.at": now.toISOString(),
      };
      if (result.state === "created") {
        if (result.eventId) set["calendar.eventId"] = result.eventId;
        if (result.tag) set["calendar.tag"] = result.tag;
      }
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope, "calendar.state": "claimed" },
            { $set: set },
            options,
          )
        ).modifiedCount === 1
      );
    },
  };
}
