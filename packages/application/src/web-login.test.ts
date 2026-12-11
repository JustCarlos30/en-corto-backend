import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  type ChatTask,
  GOOGLE_LINK_ANSWER,
  type GoogleLoginProvider,
  type WebLoginStore,
  completeGoogleLogin,
  connectFromSession,
  googleIdentity,
  handleWebLogin,
  isGoogleLinkPrompt,
  maskEmail,
  processNextOperatorCommand,
  requestGoogleLink,
  sendNextGoogleLinkPrompt,
  startGoogleLogin,
} from "./index.js";

const now = new Date("2026-12-11T15:00:00Z");
const seconds = Math.floor(now.getTime() / 1000);
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const CLIENT = "id.apps.googleusercontent.com";

/** Almacén en memoria con las mismas reglas que el de Mongo. */
function memoryStore() {
  const links = new Map<
    string,
    { operatorId: string; expiresAt: Date; seq: number }
  >();
  let seq = 0;
  const requests = new Map<
    string,
    {
      operatorId?: string;
      bindingHash: string;
      nonceHash: string;
      verifier: string;
      expiresAt: Date;
    }
  >();
  type Identity = {
    id: string;
    operatorId: string;
    sub: string;
    email: string;
    status: string;
    code?: string;
    expiresAt?: Date;
    prompted?: boolean;
  };
  const identities: Identity[] = [];
  const active = (where: Partial<Identity>) =>
    identities.find(
      (i) =>
        i.status === "active" &&
        Object.entries(where).every(([k, v]) => i[k as keyof Identity] === v),
    );
  const store = {
    issueLink: vi.fn<WebLoginStore["issueLink"]>(async (link) => {
      links.set(link.tokenHash, { ...link, seq: seq++ });
    }),
    startLogin: vi.fn<WebLoginStore["startLogin"]>(async (request, at) => {
      const { tokenHash, stateHash, ...rest } = request;
      if (tokenHash) {
        const link = links.get(tokenHash);
        if (!link || link.expiresAt <= at) return null;
        // Solo el último enlace emitido a la operadora sirve.
        if (
          [...links.values()].some(
            (l) => l.operatorId === link.operatorId && l.seq > link.seq,
          )
        )
          return null;
        links.delete(tokenHash);
        requests.set(stateHash, { ...rest, operatorId: link.operatorId });
        return { operatorId: link.operatorId };
      }
      requests.set(stateHash, rest);
      return {};
    }),
    completeLogin: vi.fn<WebLoginStore["completeLogin"]>(
      async (stateHash, bindingHash, at) => {
        const r = requests.get(stateHash);
        if (!r || r.bindingHash !== bindingHash || r.expiresAt <= at)
          return null;
        requests.delete(stateHash);
        return {
          ...(r.operatorId ? { operatorId: r.operatorId } : {}),
          nonceHash: r.nonceHash,
          verifier: r.verifier,
        };
      },
    ),
    activeOperator: vi.fn<WebLoginStore["activeOperator"]>(
      async (sub) => active({ sub })?.operatorId ?? null,
    ),
    active: vi.fn<WebLoginStore["active"]>(async (operatorId) => {
      const found = active({ operatorId });
      return found ? { email: found.email, since: now } : null;
    }),
    propose: vi.fn<WebLoginStore["propose"]>(async (identity) => {
      const owner = active({ sub: identity.sub });
      if (owner)
        return owner.operatorId === identity.operatorId ? "linked" : "taken";
      for (const i of identities)
        if (i.operatorId === identity.operatorId && i.status === "pending")
          i.status = "superseded";
      identities.push({
        ...identity,
        id: `id-${identities.length}`,
        status: "pending",
      });
      return "pending";
    }),
    claimPrompt: vi.fn<WebLoginStore["claimPrompt"]>(async (at) => {
      const next = identities.find(
        (i) =>
          i.status === "pending" &&
          !i.prompted &&
          (i.expiresAt?.getTime() ?? 0) > at.getTime(),
      );
      if (!next) return null;
      next.prompted = true;
      return {
        id: next.id,
        operatorId: next.operatorId,
        email: next.email,
        ...(next.code ? { code: next.code } : {}),
      };
    }),
    answer: vi.fn<WebLoginStore["answer"]>(
      async (operatorId, accept, at, promptId) => {
        const pending = identities.find(
          (i) =>
            i.operatorId === operatorId &&
            i.status === "pending" &&
            i.prompted &&
            (i.expiresAt?.getTime() ?? 0) > at.getTime(),
        );
        if (!pending) return "none";
        const stale =
          promptId !== undefined
            ? promptId !== pending.id
            : accept &&
              identities.some(
                (i) =>
                  i !== pending &&
                  i.operatorId === operatorId &&
                  i.prompted &&
                  (i.expiresAt?.getTime() ?? 0) > at.getTime() &&
                  (i.status === "pending" || i.status === "superseded"),
              );
        if (stale) {
          pending.status = "rejected";
          return "stale";
        }
        if (!accept) {
          pending.status = "rejected";
          return { status: "rejected", email: pending.email };
        }
        const owner = active({ sub: pending.sub });
        if (owner && owner.operatorId !== operatorId) {
          pending.status = "rejected";
          return "taken";
        }
        for (const i of identities)
          if (i.operatorId === operatorId && i.status === "active")
            i.status = "revoked";
        pending.status = "active";
        return { status: "active", email: pending.email };
      },
    ),
    unlink: vi.fn<WebLoginStore["unlink"]>(async (operatorId) => {
      const found = active({ operatorId });
      if (!found) return null;
      found.status = "revoked";
      return found.email;
    }),
  } satisfies WebLoginStore;
  return { store, identities, links, requests };
}

/** Google simulado: devuelve claims con el nonce que viajó en la URL. */
function google(overrides: Record<string, unknown> = {}) {
  let nonce = "";
  const provider = {
    clientId: CLIENT,
    authorizeUrl: vi.fn(
      (input: { state: string; nonce: string; challenge: string }) => {
        nonce = input.nonce;
        return `https://accounts.google.com/o/oauth2/v2/auth?state=${input.state}`;
      },
    ),
    exchange: vi.fn(async () => ({
      iss: "https://accounts.google.com",
      aud: CLIENT,
      sub: "1234567890",
      email: "ana.lopez@gmail.com",
      email_verified: true,
      exp: seconds + 3600,
      iat: seconds,
      nonce,
      ...overrides,
    })),
  } satisfies GoogleLoginProvider;
  return provider;
}

async function roundTrip(
  s: ReturnType<typeof memoryStore>,
  provider: ReturnType<typeof google>,
  options: { token?: string; hasOperator?: (id: string) => boolean } = {},
) {
  const started = await startGoogleLogin({
    store: s.store,
    provider,
    ...(options.token !== undefined ? { token: options.token } : {}),
    now,
  });
  if (!started) return null;
  const state =
    new URL(started.url).searchParams.get("state") ?? "missing-state";
  return completeGoogleLogin({
    store: s.store,
    provider,
    state,
    binding: started.binding,
    code: "4/0AbCdEf-codigo",
    hasOperator: options.hasOperator ?? (() => true),
    now,
  });
}

describe("validación del id_token de Google", () => {
  const expected = {
    audience: CLIENT,
    nonceHash: sha("n"),
    now,
  };
  const claims = {
    iss: "accounts.google.com",
    aud: CLIENT,
    sub: "123",
    email: "Ana@Gmail.com",
    email_verified: true,
    exp: seconds + 60,
    iat: seconds,
    nonce: "n",
  };
  it("acepta un id_token válido e identifica por sub, con el correo enmascarado", () => {
    expect(googleIdentity(claims, expected)).toEqual({
      sub: "123",
      email: "A***@gmail.com",
    });
    expect(
      googleIdentity(
        { ...claims, aud: [CLIENT, "otra"], azp: CLIENT },
        expected,
      ),
    ).toMatchObject({ sub: "123" });
  });
  it.each([
    ["emisor ajeno", { iss: "https://evil.example" }],
    ["otra audiencia", { aud: "otro.apps.googleusercontent.com" }],
    ["audiencia múltiple sin azp", { aud: [CLIENT, "otra"] }],
    ["vencido", { exp: seconds }],
    ["exp no numérico", { exp: String(seconds + 60) }],
    ["emitido en el futuro", { iat: seconds + 3600 }],
    ["nonce distinto", { nonce: "otro" }],
    ["sin nonce", { nonce: undefined }],
    ["sin sub", { sub: undefined }],
    ["sub con caracteres raros", { sub: "a b" }],
  ])("rechaza %s", (_name, patch) => {
    expect(googleIdentity({ ...claims, ...patch }, expected)).toBeNull();
  });
  it("sin correo verificado no entra, aunque todo lo demás sea válido", () => {
    expect(googleIdentity({ ...claims, email_verified: false }, expected)).toBe(
      "unverified",
    );
    expect(
      googleIdentity({ ...claims, email_verified: "true" }, expected),
    ).toBe("unverified");
    expect(googleIdentity({ ...claims, email: "sin-arroba" }, expected)).toBe(
      "unverified",
    );
  });
  it("enmascara el correo sin revelar más que la inicial y el dominio", () => {
    expect(maskEmail("ana.lopez@gmail.com")).toBe("a***@gmail.com");
    expect(maskEmail("ñandú@Correo.MX")).toBe("ñ***@correo.mx");
    for (const bad of ["@gmail.com", "ana@", "ana@localhost", "a b@x.com"])
      expect(maskEmail(bad)).toBeNull();
  });
});

describe("entrar con Google (ADR 0020)", () => {
  it("una identidad vinculada y activa abre sesión; sin vincular, no", async () => {
    const s = memoryStore();
    s.identities.push({
      id: "x",
      operatorId: "op-1",
      sub: "1234567890",
      email: "a***@gmail.com",
      status: "active",
    });
    expect(await roundTrip(s, google())).toEqual({
      kind: "session",
      operatorId: "op-1",
      identity: "1234567890",
    });
    expect(await roundTrip(s, google({ sub: "999" }))).toEqual({
      kind: "unlinked",
    });
    // La operadora ya no existe (cuenta suspendida o fija retirada).
    expect(await roundTrip(s, google(), { hasOperator: () => false })).toEqual({
      kind: "unlinked",
    });
  });

  it("solo guarda hashes de state, nonce y binding; el verificador PKCE no sale del servidor", async () => {
    const s = memoryStore();
    const provider = google();
    const started = await startGoogleLogin({ store: s.store, provider, now });
    const call = s.store.startLogin.mock.calls[0]?.[0];
    const url = new URL(started?.url ?? "");
    const state = url.searchParams.get("state") ?? "";
    expect(call?.stateHash).toBe(sha(state));
    expect(call?.bindingHash).toBe(sha(started?.binding ?? ""));
    expect(call?.nonceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(call?.expiresAt.getTime()).toBe(now.getTime() + 600_000);
    expect(started?.url).not.toContain(call?.verifier ?? "x");
    const challenge = provider.authorizeUrl.mock.calls[0]?.[0].challenge;
    expect(challenge).toBe(
      createHash("sha256")
        .update(call?.verifier ?? "")
        .digest("base64url"),
    );
  });

  it("el regreso exige el mismo navegador, una sola vez", async () => {
    const s = memoryStore();
    const provider = google();
    const started = await startGoogleLogin({ store: s.store, provider, now });
    const state = new URL(started?.url ?? "").searchParams.get("state") ?? "";
    const base = {
      store: s.store,
      provider,
      state,
      code: "c",
      hasOperator: () => true,
      now,
    };
    const otherBrowser = Buffer.alloc(32, 1).toString("base64url");
    expect(
      await completeGoogleLogin({ ...base, binding: otherBrowser }),
    ).toEqual({ kind: "rejected" });
    expect(provider.exchange).not.toHaveBeenCalled();
    expect(await completeGoogleLogin({ ...base, binding: "corto" })).toEqual({
      kind: "rejected",
    });
    expect(
      await completeGoogleLogin({
        ...base,
        binding: started?.binding ?? "",
        code: "con espacio",
      }),
    ).toEqual({ kind: "rejected" });
  });

  it("si Google falla o el id_token no valida, falla sin abrir sesión", async () => {
    const s = memoryStore();
    const broken = google();
    broken.exchange.mockRejectedValueOnce(new Error("detalle"));
    expect(await roundTrip(s, broken)).toEqual({ kind: "failed" });
    expect(await roundTrip(s, google({ aud: "otro" }))).toEqual({
      kind: "failed",
    });
    expect(await roundTrip(s, google({ email_verified: false }))).toEqual({
      kind: "unverified",
    });
  });

  it("vincular: el enlace de WhatsApp deja la vinculación pendiente hasta su Sí", async () => {
    const s = memoryStore();
    const text = await requestGoogleLink({
      store: s.store,
      operatorId: "op-1",
      origin: "https://encorto.test",
      now,
    });
    const token = /\/vincular#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? "";
    expect(token).toHaveLength(43);
    expect(text).toContain("Vence en 10 minutos");
    expect(JSON.stringify(s.store.issueLink.mock.calls)).not.toContain(token);
    expect(s.store.issueLink.mock.calls[0]?.[0]).toMatchObject({
      tokenHash: sha(token),
      operatorId: "op-1",
      expiresAt: new Date(now.getTime() + 600_000),
    });
    // Login con Google desde el enlace → pendiente, sin sesión.
    const linked = await roundTrip(s, google(), { token });
    expect(linked).toEqual({
      kind: "pending",
      code: expect.stringMatching(/^\d{4}$/),
    });
    const code = linked?.kind === "pending" ? linked.code : "";
    expect(s.store.propose).toHaveBeenCalledWith(
      {
        operatorId: "op-1",
        sub: "1234567890",
        email: "a***@gmail.com",
        code,
        expiresAt: new Date(now.getTime() + 600_000),
      },
      now,
    );
    // El enlace sirve una vez: un segundo uso (interceptado) no arranca.
    expect(await roundTrip(s, google(), { token })).toBeNull();
    // Mientras no confirme, entrar con esa cuenta no abre sesión.
    expect(await roundTrip(s, google())).toEqual({ kind: "unlinked" });

    // El worker le pregunta por WhatsApp con botones.
    const send = vi.fn(async () => {});
    expect(await sendNextGoogleLinkPrompt({ store: s.store, send, now })).toBe(
      true,
    );
    const [operatorId, id, prompt] = (send.mock.calls[0] ?? []) as unknown as [
      string,
      string,
      string,
    ];
    expect(operatorId).toBe("op-1");
    expect(id).toMatch(/^google-/);
    expect(prompt).toContain("a***@gmail.com");
    // El mismo código que vio en su pantalla al volver de Google.
    expect(prompt).toContain(`Código: *${code}*`);
    expect(isGoogleLinkPrompt(prompt)).toBe(true);
    expect(prompt.endsWith(GOOGLE_LINK_ANSWER)).toBe(true);
    expect(await sendNextGoogleLinkPrompt({ store: s.store, send, now })).toBe(
      false,
    );

    // Su «Sí vincular» la activa.
    const reply = await handleWebLogin({
      store: s.store,
      operation: { kind: "googleAnswer", accept: true },
      operatorId: "op-1",
      origin: "https://encorto.test",
      now,
    });
    expect(reply).toContain("quedó vinculada");
    expect(reply).toContain("https://encorto.test/panel");
    expect(await roundTrip(s, google())).toEqual({
      kind: "session",
      operatorId: "op-1",
      identity: "1234567890",
    });
  });

  it("vincular con un enlace interceptado: el No de la operadora lo deja sin efecto", async () => {
    const s = memoryStore();
    const text = await requestGoogleLink({
      store: s.store,
      operatorId: "op-1",
      origin: "https://encorto.test",
      now,
    });
    const token = /#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? "";
    const attacker = google({ sub: "666", email: "intruso@evil.example" });
    expect((await roundTrip(s, attacker, { token }))?.kind).toBe("pending");
    const send = vi.fn(async () => {});
    await sendNextGoogleLinkPrompt({ store: s.store, send, now });
    expect(JSON.stringify(send.mock.calls)).toContain("i***@evil.example");
    expect(
      await handleWebLogin({
        store: s.store,
        operation: { kind: "googleAnswer", accept: false },
        operatorId: "op-1",
        origin: "https://encorto.test",
        now,
      }),
    ).toContain("No vinculé i***@evil.example");
    expect(await roundTrip(s, attacker)).toEqual({ kind: "unlinked" });
  });

  it("solo el último enlace de Vincular Google sirve; uno anterior ya no arranca", async () => {
    const s = memoryStore();
    const link = async () => {
      const text = await requestGoogleLink({
        store: s.store,
        operatorId: "op-1",
        origin: "https://encorto.test",
        now,
      });
      return /#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? "";
    };
    const first = await link();
    const second = await link();
    expect(await roundTrip(s, google(), { token: first })).toBeNull();
    expect((await roundTrip(s, google(), { token: second }))?.kind).toBe(
      "pending",
    );
  });

  it("el Sí de una confirmación ya reemplazada no activa la nueva (enlace interceptado)", async () => {
    const s = memoryStore();
    const send = vi.fn(async () => {});
    const link = async () => {
      const text = await requestGoogleLink({
        store: s.store,
        operatorId: "op-1",
        origin: "https://encorto.test",
        now,
      });
      return /#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? "";
    };
    // Ella completa su enlace y recibe su confirmación.
    expect((await roundTrip(s, google(), { token: await link() }))?.kind).toBe(
      "pending",
    );
    await sendNextGoogleLinkPrompt({ store: s.store, send, now });
    // Otro enlace (p. ej. del asistente) lo intercepta alguien y se cuela.
    const attacker = google({ sub: "666", email: "a.x@gmail.com" });
    expect((await roundTrip(s, attacker, { token: await link() }))?.kind).toBe(
      "pending",
    );
    await sendNextGoogleLinkPrompt({ store: s.store, send, now });
    const ids = send.mock.calls.map((c) =>
      String((c as unknown[])[1]).replace(/^google-/, ""),
    );
    expect(ids).toHaveLength(2);
    const answer = (prompt?: string) =>
      handleWebLogin({
        store: s.store,
        operation: {
          kind: "googleAnswer",
          accept: true,
          ...(prompt ? { prompt } : {}),
        },
        operatorId: "op-1",
        origin: "https://encorto.test",
        now,
      });
    // Toca «Sí, vincular» en el PRIMER mensaje: no se activa la del intruso.
    expect(await answer(ids[0])).toContain("Por seguridad no vinculé nada");
    expect(await roundTrip(s, attacker)).toEqual({ kind: "unlinked" });
    expect(await answer(ids[1])).toContain("No hay ninguna vinculación");
  });

  it("un «Sí vincular» escrito, con dos confirmaciones en la ventana, no activa nada", async () => {
    const s = memoryStore();
    const send = vi.fn(async () => {});
    for (const sub of ["1234567890", "666"]) {
      const text = await requestGoogleLink({
        store: s.store,
        operatorId: "op-1",
        origin: "https://encorto.test",
        now,
      });
      const token = /#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? "";
      await roundTrip(s, google({ sub }), { token });
      await sendNextGoogleLinkPrompt({ store: s.store, send, now });
    }
    const reply = await handleWebLogin({
      store: s.store,
      operation: { kind: "googleAnswer", accept: true },
      operatorId: "op-1",
      origin: "https://encorto.test",
      now,
    });
    expect(reply).toContain("Por seguridad no vinculé nada");
    expect(await s.store.activeOperator("666")).toBeNull();
    expect(await s.store.activeOperator("1234567890")).toBeNull();
  });

  it("una identidad de otra operadora no se puede vincular; la propia abre sesión", async () => {
    const s = memoryStore();
    s.identities.push({
      id: "x",
      operatorId: "op-2",
      sub: "1234567890",
      email: "a***@gmail.com",
      status: "active",
    });
    for (const [operatorId, kind] of [
      ["op-1", "taken"],
      ["op-2", "session"],
    ] as const) {
      const text = await requestGoogleLink({
        store: s.store,
        operatorId,
        origin: "https://encorto.test",
        now,
      });
      const token = /#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? "";
      expect((await roundTrip(s, google(), { token }))?.kind).toBe(kind);
    }
    // Una vinculación de una operadora que ya no existe no avanza.
    const text = await requestGoogleLink({
      store: s.store,
      operatorId: "op-3",
      origin: "https://encorto.test",
      now,
    });
    const token = /#([A-Za-z0-9_-]{43})/.exec(text)?.[1] ?? "";
    expect(
      await roundTrip(s, google({ sub: "777" }), {
        token,
        hasOperator: (id) => id !== "op-3",
      }),
    ).toEqual({ kind: "rejected" });
  });

  it("desvincular y respuestas sin pendiente", async () => {
    const s = memoryStore();
    const run = (
      operation: Parameters<typeof handleWebLogin>[0]["operation"],
    ) =>
      handleWebLogin({
        store: s.store,
        operation,
        operatorId: "op-1",
        origin: "https://encorto.test",
        now,
      });
    expect(await run({ kind: "googleUnlink" })).toContain(
      "No tienes una cuenta de Google vinculada",
    );
    expect(await run({ kind: "googleAnswer", accept: true })).toContain(
      "No hay ninguna vinculación pendiente",
    );
    s.identities.push({
      id: "x",
      operatorId: "op-1",
      sub: "1",
      email: "a***@gmail.com",
      status: "active",
    });
    expect(await run({ kind: "googleLink" })).toContain(
      "Ya tienes vinculada a***@gmail.com",
    );
    expect(await run({ kind: "googleUnlink" })).toContain(
      "desvinculé a***@gmail.com",
    );
    expect(await s.store.activeOperator("1")).toBeNull();
  });
});

describe("chat: Vincular Google y la Ayuda", () => {
  function chatFixture(task: ChatTask, authorized = true) {
    const chat = {
      enqueue: vi.fn(),
      claim: vi.fn(async () => task),
      authorized: vi.fn(async () => authorized),
      signOut: vi.fn(),
      finish: vi.fn(),
    };
    const handle = vi.fn(async () => "enlace o respuesta");
    const operation = vi.fn(async () => "operación");
    return {
      deps: {
        chat,
        mode: "live" as const,
        templates: {
          insert: vi.fn(),
          claim: vi.fn(),
          get: vi.fn(),
          finish: vi.fn(),
        },
        claimTemplate: vi.fn(),
        sender: null,
        hasPatient: false,
        hasOperator: () => true,
        usage: vi.fn(),
        latestReply: vi.fn(async () => null),
        reply: vi.fn(),
        now: () => now,
        operation,
        webLogin: { panel: "https://encorto.test/panel", handle },
      },
      handle,
      operation,
    };
  }
  const task = (over: Partial<ChatTask>): ChatTask => ({
    id: "m",
    operatorId: "op",
    grantId: "g",
    command: "operacion",
    ...over,
  });

  it("las operaciones de Google van a su manejador, con la sesión del chat", async () => {
    const f = chatFixture(task({ operation: { kind: "googleLink" } }));
    await processNextOperatorCommand(f.deps);
    expect(f.handle).toHaveBeenCalledOnce();
    expect(f.operation).not.toHaveBeenCalled();
    expect(f.deps.reply).toHaveBeenCalledWith("op", "m", "enlace o respuesta");
  });

  it("sin sesión del chat no se vincula ni se confirma nada", async () => {
    const f = chatFixture(
      task({ operation: { kind: "googleAnswer", accept: true } }),
      false,
    );
    await processNextOperatorCommand(f.deps);
    expect(f.handle).not.toHaveBeenCalled();
    expect(f.deps.reply).toHaveBeenCalledWith(
      "op",
      "m",
      expect.stringContaining("Entrar"),
    );
  });

  it("la Ayuda dice cómo entrar a la web con Google", async () => {
    const f = chatFixture(task({ command: "ayuda" }));
    await processNextOperatorCommand(f.deps);
    const text = String(f.deps.reply.mock.calls[0]?.[2]);
    expect(text).toContain("Entrar con Google");
    expect(text).toContain("https://encorto.test/panel");
    expect(text).toContain("Vincular Google");
    expect(text).not.toContain("/acceso");
  });
});

describe("panel de una cuenta propia: conectar Google Calendar", () => {
  it("la solicitud va a la plataforma y la conexión vigente se mira en su consultorio", async () => {
    const tenant = {
      get: vi.fn(async () => null),
      issue: vi.fn(),
      start: vi.fn(),
    };
    const requests = {
      issue: vi.fn(async () => {}),
      start: vi.fn(async () => ({ provider: "google-calendar" as const })),
    };
    const provider = {
      provider: "google-calendar" as const,
      scopes: [],
      authorizeUrl: () => "https://accounts.google.com/x",
      exchange: vi.fn(),
      account: vi.fn(),
      refresh: vi.fn(),
      revoke: vi.fn(),
    };
    const result = await connectFromSession({
      store: tenant as never,
      requests: requests as never,
      providers: new Map([["google-calendar", provider]]),
      provider: "google-calendar",
      operatorId: "cuenta",
      now,
    });
    expect(result).toMatchObject({ url: "https://accounts.google.com/x" });
    expect(tenant.get).toHaveBeenCalledWith("google-calendar");
    expect(requests.issue).toHaveBeenCalledOnce();
    expect(requests.start).toHaveBeenCalledOnce();
    expect(tenant.issue).not.toHaveBeenCalled();
    expect(tenant.start).not.toHaveBeenCalled();
  });
});
