import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  type CompleteGoogleLoginDeps,
  clientChallengeOf,
  completeGoogleLogin,
  type GoogleLoginProvider,
  googleIdentity,
  maskEmail,
  startGoogleLogin,
  type WebLoginStore,
} from "./index.js";

const now = new Date("2026-12-11T15:00:00Z");
const seconds = Math.floor(now.getTime() / 1000);
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const CLIENT = "id.apps.googleusercontent.com";

/** Almacén en memoria con las mismas reglas que el de Mongo. */
function memoryStore() {
  const requests = new Map<
    string,
    {
      bindingHash: string;
      nonceHash: string;
      verifier: string;
      expiresAt: Date;
      client?: "dashboard" | "app";
      clientChallenge?: string;
    }
  >();
  type Identity = {
    id: string;
    operatorId: string;
    sub: string;
    email: string;
    status: string;
  };
  const identities: Identity[] = [];
  type Exchange = Parameters<WebLoginStore["issueExchange"]>[0] & {
    used?: boolean;
  };
  const exchanges = new Map<string, Exchange>();
  const store = {
    startLogin: vi.fn<WebLoginStore["startLogin"]>(async (request) => {
      const { stateHash, ...rest } = request;
      requests.set(stateHash, rest);
    }),
    completeLogin: vi.fn<WebLoginStore["completeLogin"]>(
      async (stateHash, bindingHash, at) => {
        const r = requests.get(stateHash);
        if (!r || r.bindingHash !== bindingHash || r.expiresAt <= at)
          return null;
        requests.delete(stateHash);
        return {
          nonceHash: r.nonceHash,
          verifier: r.verifier,
          client: r.client ?? "dashboard",
          ...(r.clientChallenge ? { clientChallenge: r.clientChallenge } : {}),
        };
      },
    ),
    activeOperator: vi.fn<WebLoginStore["activeOperator"]>(
      async (sub) =>
        identities.find((i) => i.status === "active" && i.sub === sub)
          ?.operatorId ?? null,
    ),
    link: vi.fn<WebLoginStore["link"]>(async (identity) => {
      if (
        identities.some(
          (i) =>
            i.status === "active" &&
            (i.sub === identity.sub || i.operatorId === identity.operatorId),
        )
      )
        return "taken";
      identities.push({
        id: `i${identities.length}`,
        status: "active",
        ...identity,
      });
      return "linked";
    }),
    issueExchange: vi.fn<WebLoginStore["issueExchange"]>(async (exchange) => {
      exchanges.set(exchange.codeHash, { ...exchange });
    }),
    takeExchange: vi.fn<WebLoginStore["takeExchange"]>(
      async (codeHash, challenge, at) => {
        const e = exchanges.get(codeHash);
        if (
          !e ||
          e.used ||
          e.expiresAt <= at ||
          e.clientChallenge !== challenge
        )
          return null;
        e.used = true;
        return {
          operatorId: e.operatorId,
          identity: e.identity,
          scope: e.scope,
        };
      },
    ),
  } satisfies WebLoginStore;
  return { store, identities, requests, exchanges };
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
  options: Partial<
    Pick<CompleteGoogleLoginDeps, "hasOperator" | "operatorForEmail" | "signup">
  > & { clientChallenge?: string } = {},
) {
  const { clientChallenge, ...deps } = options;
  const started = await startGoogleLogin({
    store: s.store,
    provider,
    now,
    ...(clientChallenge ? { client: "app" as const, clientChallenge } : {}),
  });
  const state =
    new URL(started.url).searchParams.get("state") ?? "missing-state";
  return completeGoogleLogin({
    store: s.store,
    provider,
    state,
    binding: started.binding,
    code: "4/0AbCdEf-codigo",
    hasOperator: () => true,
    ...deps,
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
      verifiedEmail: "ana@gmail.com",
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
  it("una identidad vinculada y activa deja un código de canje; sin vincular y sin alta, no", async () => {
    const s = memoryStore();
    s.identities.push({
      id: "x",
      operatorId: "op-1",
      sub: "1234567890",
      email: "a***@gmail.com",
      status: "active",
    });
    const result = await roundTrip(s, google());
    expect(result).toMatchObject({
      kind: "session",
      operatorId: "op-1",
      identity: "1234567890",
      scope: "operator",
      client: "dashboard",
    });
    // Solo el digest del código se guarda; vence en 60 s.
    const code = result.kind === "session" ? result.code : "";
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const issued = s.store.issueExchange.mock.calls[0]?.[0];
    expect(issued?.codeHash).toBe(sha(code));
    expect(issued?.expiresAt.getTime()).toBe(now.getTime() + 60_000);
    expect(JSON.stringify(s.store.issueExchange.mock.calls)).not.toContain(
      code,
    );
    expect(await roundTrip(s, google({ sub: "999" }))).toEqual({
      kind: "unlinked",
      client: "dashboard",
    });
    // La operadora ya no existe (cuenta suspendida o fija retirada).
    expect(await roundTrip(s, google(), { hasOperator: () => false })).toEqual({
      kind: "unlinked",
      client: "dashboard",
    });
  });

  it("un correo de BUSINESS_OPERATOR_EMAILS entra como operadora fija y queda vinculado", async () => {
    const s = memoryStore();
    const fixed = (email: string) =>
      email === "ana.lopez@gmail.com" ? "fija-ana" : undefined;
    const first = await roundTrip(s, google(), { operatorForEmail: fixed });
    expect(first).toMatchObject({
      kind: "session",
      operatorId: "fija-ana",
      scope: "operator",
    });
    expect(s.identities).toEqual([
      expect.objectContaining({
        sub: "1234567890",
        operatorId: "fija-ana",
        email: "a***@gmail.com",
        status: "active",
      }),
    ]);
    // Correo en mayúsculas en Google: se compara en minúsculas.
    const other = memoryStore();
    expect(
      await roundTrip(other, google({ email: "Ana.Lopez@Gmail.com" }), {
        operatorForEmail: fixed,
      }),
    ).toMatchObject({ operatorId: "fija-ana" });
    // Otra cuenta de Google con el mismo correo no le quita el vínculo.
    expect(
      await roundTrip(s, google({ sub: "otra" }), { operatorForEmail: fixed }),
    ).toEqual({ kind: "unlinked", client: "dashboard" });
    // Correo sin verificar: nunca se mira la lista.
    const unverified = memoryStore();
    expect(
      await roundTrip(unverified, google({ email_verified: false }), {
        operatorForEmail: fixed,
      }),
    ).toEqual({ kind: "unverified", client: "dashboard" });
    expect(unverified.identities).toEqual([]);
  });

  it("una cuenta de Google nueva con alta abierta abre un alta (sesión signup) sin teléfono", async () => {
    const s = memoryStore();
    const accounts = {
      get: vi.fn(async () => null),
      touch: vi.fn(async () => "ok" as const),
      setPlatformClabeOwner: vi.fn(async () => {}),
    };
    const signup = {
      accounts: accounts as unknown as NonNullable<
        CompleteGoogleLoginDeps["signup"]
      >["accounts"],
      accountId: (sub: string) => `g-${sub}`,
    };
    const result = await roundTrip(s, google(), {
      hasOperator: () => false,
      signup,
    });
    // Sin PLATFORM_CLABE_OWNER_EMAILS nadie es dueña de la CLABE reservada.
    expect(accounts.setPlatformClabeOwner).toHaveBeenCalledWith(
      "g-1234567890",
      false,
    );
    expect(result).toMatchObject({
      kind: "session",
      operatorId: "g-1234567890",
      scope: "signup",
    });
    expect(accounts.touch).toHaveBeenCalledWith("g-1234567890", "", now);
    expect(s.identities).toHaveLength(1);
    // Vuelve antes de terminar el alta: misma cuenta, sigue en alta.
    expect(
      await roundTrip(s, google(), { hasOperator: () => false, signup }),
    ).toMatchObject({ operatorId: "g-1234567890", scope: "signup" });
    // Tope diario de prospectos.
    accounts.touch.mockResolvedValueOnce("limit" as never);
    expect(
      await roundTrip(s, google(), { hasOperator: () => false, signup }),
    ).toEqual({ kind: "limit", client: "dashboard" });
    // Sin alta abierta: no-vinculada.
    expect(
      await roundTrip(memoryStore(), google(), { hasOperator: () => false }),
    ).toEqual({ kind: "unlinked", client: "dashboard" });
  });

  it("dueña de la CLABE reservada (D22): solo con correo verificado en la lista, en su cuenta propia", async () => {
    const OWNER = "duena@example.com";
    const accounts = {
      get: vi.fn(async () => ({ status: "activa" })),
      touch: vi.fn(async () => "ok" as const),
      setPlatformClabeOwner: vi.fn(async () => {}),
    };
    const signup = {
      accounts: accounts as unknown as NonNullable<
        CompleteGoogleLoginDeps["signup"]
      >["accounts"],
      accountId: (sub: string) => `g-${sub}`,
      platformClabeOwner: (email: string) => email === OWNER,
    };
    // Correo de la lista (Google lo manda con mayúsculas): se marca.
    expect(
      await roundTrip(memoryStore(), google({ email: "Duena@Example.com" }), {
        hasOperator: () => false,
        signup,
      }),
    ).toMatchObject({ kind: "session", operatorId: "g-1234567890" });
    expect(accounts.setPlatformClabeOwner).toHaveBeenLastCalledWith(
      "g-1234567890",
      true,
    );
    // Otro correo: se desmarca (quitarla de la lista la retira al volver).
    await roundTrip(memoryStore(), google({ email: "otra@example.com" }), {
      hasOperator: () => false,
      signup,
    });
    expect(accounts.setPlatformClabeOwner).toHaveBeenLastCalledWith(
      "g-1234567890",
      false,
    );
    accounts.setPlatformClabeOwner.mockClear();
    // Correo sin verificar: ni entra ni se marca.
    expect(
      await roundTrip(
        memoryStore(),
        google({ email: OWNER, email_verified: false }),
        { hasOperator: () => false, signup },
      ),
    ).toMatchObject({ kind: "unverified" });
    // Operadora fija por correo (no es su cuenta propia): no se toca.
    await roundTrip(memoryStore(), google({ email: OWNER }), {
      operatorForEmail: () => "fija-1",
      hasOperator: (id) => id === "fija-1",
      signup,
    });
    expect(accounts.setPlatformClabeOwner).not.toHaveBeenCalled();
  });

  it("usuarios de prueba enlazados (D23): el login con Google de la dueña guarda solo digests y los quita al dejar de estar configurados", async () => {
    const accounts = {
      get: vi.fn(async () => ({ status: "activa" })),
      touch: vi.fn(async () => "ok" as const),
      setPlatformClabeOwner: vi.fn(async () => {}),
      setTestLoginLinks: vi.fn(async () => {}),
    };
    let configured: Record<string, string[]> = {
      "duena@example.com": ["digest-jurado"],
    };
    const signup = {
      accounts: accounts as unknown as NonNullable<
        CompleteGoogleLoginDeps["signup"]
      >["accounts"],
      accountId: (sub: string) => `g-${sub}`,
      testLoginLinks: (email: string) => configured[email] ?? [],
    };
    await roundTrip(memoryStore(), google({ email: "Duena@Example.com" }), {
      hasOperator: () => false,
      signup,
    });
    expect(accounts.setTestLoginLinks).toHaveBeenLastCalledWith(
      "g-1234567890",
      ["digest-jurado"],
    );
    configured = {};
    await roundTrip(memoryStore(), google({ email: "duena@example.com" }), {
      hasOperator: () => false,
      signup,
    });
    expect(accounts.setTestLoginLinks).toHaveBeenLastCalledWith(
      "g-1234567890",
      [],
    );
    // Operadora fija por correo (no es su cuenta propia): no se toca.
    accounts.setTestLoginLinks.mockClear();
    configured = { "duena@example.com": ["digest-jurado"] };
    await roundTrip(memoryStore(), google({ email: "duena@example.com" }), {
      operatorForEmail: () => "fija-1",
      hasOperator: (id) => id === "fija-1",
      signup,
    });
    expect(accounts.setTestLoginLinks).not.toHaveBeenCalled();
  });

  it("la app guarda su reto y el código solo se canjea con él", async () => {
    const s = memoryStore();
    const verifier = Buffer.alloc(32, 7).toString("base64url");
    const result = await roundTrip(s, google({ sub: "app-user" }), {
      operatorForEmail: () => "fija",
      clientChallenge: clientChallengeOf(verifier),
    });
    expect(result).toMatchObject({ kind: "session", client: "app" });
    expect(s.store.issueExchange.mock.calls[0]?.[0].clientChallenge).toBe(
      clientChallengeOf(verifier),
    );
    await expect(
      startGoogleLogin({
        store: s.store,
        provider: google(),
        now,
        client: "app",
        clientChallenge: "corto",
      }),
    ).rejects.toThrow();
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
    expect(await roundTrip(s, broken)).toEqual({
      kind: "failed",
      client: "dashboard",
    });
    expect(await roundTrip(s, google({ aud: "otro" }))).toEqual({
      kind: "failed",
      client: "dashboard",
    });
    expect(await roundTrip(s, google({ email_verified: false }))).toEqual({
      kind: "unverified",
      client: "dashboard",
    });
  });
});
