import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  completeGoogleLogin,
  connectFromSession,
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
        return { nonceHash: r.nonceHash, verifier: r.verifier };
      },
    ),
    activeOperator: vi.fn<WebLoginStore["activeOperator"]>(
      async (sub) =>
        identities.find((i) => i.status === "active" && i.sub === sub)
          ?.operatorId ?? null,
    ),
  } satisfies WebLoginStore;
  return { store, identities, requests };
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
  options: { hasOperator?: (id: string) => boolean } = {},
) {
  const started = await startGoogleLogin({ store: s.store, provider, now });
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
