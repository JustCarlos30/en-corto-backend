import type { McpCaller } from "@yacayo/application";
import { type Transport, call, field } from "./http.js";

// Google Calendar por su API REST v3, sin servidor MCP. Implementa el mismo
// puerto (lista fija de herramientas) para que skills, planes y aprobación no
// cambien: list_events, search_events y create_event se traducen a
// GET/POST /calendars/primary/events. Nada más se puede llamar.

export const GOOGLE_CALENDAR_API = "https://www.googleapis.com/calendar/v3";

/** Consultorios en México: CDMX es UTC-6 todo el año (sin horario de verano). */
const MX_OFFSET = "-06:00";
const OFFSET = /(Z|[+-]\d{2}:\d{2})$/;
/** La búsqueda mira desde 30 días atrás para no devolver eventos de hace años. */
const SEARCH_BACK_MS = 30 * 86_400_000;

const withOffset = (value: unknown) =>
  typeof value === "string" && value
    ? OFFSET.test(value)
      ? value
      : `${value}${MX_OFFSET}`
    : "";
const str = (value: unknown) => (typeof value === "string" ? value : "");
const int = (value: unknown, max: number) =>
  typeof value === "number" && Number.isInteger(value) && value > 0
    ? Math.min(value, max)
    : max;

export function createGoogleCalendarRest(
  transport: Transport = fetch,
  now: () => Date = () => new Date(),
): McpCaller {
  return {
    async callTool(base, tool, args, accessToken) {
      const events = `${base}/calendars/primary/events`;
      const auth = { authorization: `Bearer ${accessToken}` };
      let url: string;
      let init: RequestInit;
      if (tool === "list_events" || tool === "search_events") {
        const query = new URLSearchParams({
          singleEvents: "true",
          orderBy: "startTime",
        });
        if (tool === "list_events") {
          query.set("timeMin", withOffset(args.startTime));
          query.set("timeMax", withOffset(args.endTime));
          query.set("maxResults", String(int(args.pageSize, 250)));
        } else {
          query.set("q", str(args.query).slice(0, 80));
          query.set(
            "timeMin",
            new Date(now().getTime() - SEARCH_BACK_MS).toISOString(),
          );
          query.set("maxResults", String(int(args.pageSize, 10)));
        }
        url = `${events}?${query}`;
        init = { method: "GET", headers: auth };
      } else if (tool === "create_event") {
        // sendUpdates=none y sin invitados ni Meet: nadie recibe correos.
        url = `${events}?sendUpdates=none`;
        init = {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({
            summary: str(args.summary).slice(0, 200),
            description: str(args.description).slice(0, 500),
            start: { dateTime: withOffset(args.startTime) },
            end: { dateTime: withOffset(args.endTime) },
          }),
        };
      } else {
        throw new Error(`Herramienta de calendario no permitida: ${tool}`);
      }
      const { status, body } = await call(transport, url, init);
      if (status === 401 || status === 403) return "unauthorized";
      if (status < 200 || status >= 300) return { text: "", isError: true };
      // Misma forma que devolvía el servidor MCP: { events: [...] }.
      const items = field(body, "items");
      return {
        text: JSON.stringify(
          tool === "create_event"
            ? { id: str(field(body, "id")) }
            : { events: Array.isArray(items) ? items : [] },
        ),
        isError: false,
      };
    },
  };
}
