import { describe, expect, it } from "vitest";
import { conversationMessages } from "./planner.js";

describe("historial para Claude", () => {
  it("alterna roles, empieza por la operadora y termina en el asistente", () => {
    expect(
      conversationMessages([
        { role: "asistente", text: "huérfano" },
        { role: "operadora", text: "Mándale el recordatorio" },
        { role: "operadora", text: "a la de las 10" },
        { role: "asistente", text: "¿A quién?" },
        { role: "operadora", text: "sin respuesta todavía" },
      ]),
    ).toEqual([
      { role: "user", content: "Mándale el recordatorio\na la de las 10" },
      { role: "assistant", content: "¿A quién?" },
    ]);
  });

  it("recorta cada turno y omite los vacíos", () => {
    const out = conversationMessages([
      { role: "operadora", text: "x".repeat(900) },
      { role: "asistente", text: "   " },
      { role: "asistente", text: "ok" },
    ]);
    expect(out).toHaveLength(2);
    expect((out[0]?.content as string | undefined)?.length).toBe(600);
  });
});
