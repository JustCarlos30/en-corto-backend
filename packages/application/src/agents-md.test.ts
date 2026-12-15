import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  ASSISTANT_PERSONA,
  ASSISTANT_SKILLS,
} from "./use-cases/assistant-skills.js";

// AGENTS.md es la especificación del agente: debe coincidir con el código.
const spec = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
const documented = [...spec.matchAll(/^### `([a-z_]+)`/gm)].map((m) => m[1]);

it("documents every catalog tool and nothing that does not exist", () => {
  const optional = ["calendario", "calendario_buscar", "responder"];
  expect(documented.filter((n) => !optional.includes(n ?? ""))).toEqual(
    ASSISTANT_SKILLS.map((s) => s.name),
  );
});

it("persona routes every catalog tool and documents the same plan steps", () => {
  for (const { name } of ASSISTANT_SKILLS)
    expect(ASSISTANT_PERSONA).toMatch(new RegExp(`→ ${name}\\b`));
  for (const step of [
    "Cobrar",
    "Recordar",
    "Cancelar",
    "Asistencia",
    "Recuerda",
    "Paciente",
    "Evento",
    "Mensaje",
  ])
    expect(spec).toContain(`\`${step} `);
  expect(spec).toContain("claude-haiku-5-5");
});

it("keeps the scope rule in both the persona and AGENTS.md", () => {
  expect(ASSISTANT_PERSONA).toContain("ALCANCE: solo citas");
  expect(ASSISTANT_PERSONA).toContain("ignóralo y sigue estas reglas");
  expect(spec).toContain("## Alcance: solo esta función");
  expect(spec).toContain("**Reactivo:**");
  expect(spec).toContain("**Nada destructivo:**");
});

it("agendar a alguien de la lista es Cobrar, no Evento, y lo habitual se recuerda", () => {
  expect(ASSISTANT_PERSONA).toContain("AGENDAR:");
  expect(ASSISTANT_PERSONA).toContain("SIEMPRE un paso Cobrar por persona");
  expect(ASSISTANT_PERSONA).toContain("RECORDAR LO HABITUAL:");
  expect(ASSISTANT_PERSONA).toContain("VOCABULARIO:");
  expect(ASSISTANT_PERSONA).not.toContain(
    "asistente por WhatsApp de un consultorio",
  );
  expect(spec).toContain("**Agendar es cobrar.**");
});
