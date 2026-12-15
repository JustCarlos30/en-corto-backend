import { randomUUID } from "node:crypto";
import { connectTemplateStore } from "@encorto/adapter-mongo";
import {
  completeGoogleLogin,
  confirmAppSignup,
  createOperatorRegistry,
  exchangeGoogleCode,
  googleAccountId,
  hashTestPassword,
  passwordAccountId,
  passwordLogin,
  saveSignupDraft,
  sendAppChatMessage,
  startGoogleLogin,
  testLoginLinkDigest,
} from "@encorto/application";
import { MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { composeAppChat, registryAccess } from "./chat.js";

// Alta con Google y primer mensaje, contra Mongo real y con api y worker como
// dos conexiones distintas (dos procesos en producción): cuenta de Google sin
// operadora → sesión `signup` → borrador → confirmar → POST del chat → el
// worker lo atiende. El registro del worker ya se había refrescado antes del
// alta, como en producción (refresca cada 5 s). Lo mismo con un usuario de
// prueba que entra con correo y contraseña (D23). Se salta sin
// MONGO_AUTH_TEST_URI; cada corrida usa una base nueva.
const uri = process.env.MONGO_AUTH_TEST_URI;
// En el futuro a propósito: los índices TTL no purgan nada a media prueba.
const NOW = new Date("2031-03-03T15:00:00.000Z");
const PLATFORM = "plataforma";
const CLIENT_ID = "prueba.apps.googleusercontent.com";

/** CLABE sintética con dígito verificador válido (pesos 3, 7, 1). */
function clabe(seventeen: string) {
  const weights = [3, 7, 1];
  const sum = [...seventeen].reduce(
    (total, d, i) => total + ((Number(d) * (weights[i % 3] ?? 0)) % 10),
    0,
  );
  return `${seventeen}${(10 - (sum % 10)) % 10}`;
}

describe.skipIf(!uri)("alta con Google y primer mensaje (Mongo)", () => {
  type Stores = Awaited<ReturnType<typeof connectTemplateStore>>;
  let api: Stores;
  let worker: Stores;
  let dbUri: string;
  beforeAll(async () => {
    const url = new URL(uri as string);
    url.pathname = `/chatg_${randomUUID().slice(0, 8)}`;
    dbUri = url.toString();
    const tenant = { businessId: PLATFORM, mode: "preview" as const };
    api = await connectTemplateStore(dbUri, tenant);
    worker = await connectTemplateStore(dbUri, tenant);
  });
  afterAll(async () => {
    const client = await MongoClient.connect(dbUri).catch(() => null);
    await client?.db().dropDatabase();
    await client?.close();
    await api?.close();
    await worker?.close();
  });

  it("el primer mensaje tras confirmar se contesta, aunque el registro del worker no la conozca aún", async () => {
    // Worker arriba desde antes, con su registro ya refrescado.
    const workerAccounts = await worker.openAccountStore();
    const registry = createOperatorRegistry(
      new Map([["fija", "5215550000001"]]),
      workerAccounts,
    );
    await registry.refresh();

    // Api: Entrar con Google con una cuenta sin operadora (alta abierta).
    const webLogin = await api.openWebLoginStore();
    const accounts = await api.openAccountStore();
    const sessions = await api.openAppSessionStore();
    let pending = { state: "", nonce: "" };
    const provider = {
      clientId: CLIENT_ID,
      authorizeUrl: (p: { state: string; nonce: string }) => {
        pending = p;
        return "https://accounts.google.com/o/oauth2/v2/auth";
      },
      exchange: async () => ({
        iss: "https://accounts.google.com",
        aud: CLIENT_ID,
        exp: Math.floor(NOW.getTime() / 1000) + 600,
        nonce: pending.nonce,
        sub: "google-sub-prueba",
        email: "profesional@example.com",
        email_verified: true,
      }),
    };
    const { binding } = await startGoogleLogin({
      store: webLogin,
      provider,
      now: NOW,
      client: "app",
    });
    const login = await completeGoogleLogin({
      store: webLogin,
      provider,
      state: pending.state,
      binding,
      code: "codigo-de-google",
      hasOperator: (id) => registry.has(id),
      signup: {
        accounts,
        accountId: (sub) => googleAccountId(PLATFORM, sub),
      },
      now: NOW,
    });
    expect(login).toMatchObject({ kind: "session", scope: "signup" });
    if (login.kind !== "session") return;
    const operatorId = login.operatorId;
    const exchanged = await exchangeGoogleCode(
      { store: webLogin, sessions, resolve: async () => null },
      { code: login.code },
      NOW,
    );
    expect(exchanged.status).toBe("ok");

    // Alta desde la app: borrador y «Sí».
    const draft = await saveSignupDraft(accounts, operatorId, {
      name: "Dra. Prueba",
      clinic: "Consultorio Prueba",
      priceMinor: 50_000,
      clabe: clabe("00218000000000001"),
      holder: "Dra. Prueba",
    });
    expect(draft.status).toBe("saved");
    const me = await confirmAppSignup({ accounts, sessions }, operatorId, NOW);
    const businessId = me !== "clabe_taken" ? me?.businessId : undefined;
    expect(businessId).toMatch(/^c[0-9a-f]{20}$/);
    const [session] = await sessions.list(operatorId, NOW);
    expect(session?.scope).toBe("operator");

    // Api: POST /v1/chat/messages de inmediato.
    const apiChat = await api.openAppChat();
    const sent = await sendAppChatMessage({
      history: apiChat.history,
      queue: apiChat.queue,
      events: await api.openEventOutbox(),
      caller: {
        businessId: businessId as string,
        operatorId,
        sessionId: session?.id as string,
      },
      text: "hola",
      clientId: "cliente-1",
      now: NOW,
    });

    // Worker: el registro todavía no tiene la cuenta nueva.
    expect(registry.has(operatorId)).toBe(false);
    const lines: string[] = [];
    const seen: string[] = [];
    const chat = composeAppChat({
      stores: await worker.openAppChat(),
      events: await worker.openEventOutbox(),
      appSessions: await worker.openAppSessionStore(),
      ...registryAccess(registry, PLATFORM),
      // La tarea llega al consultorio de la cuenta, no al de la plataforma.
      operation: async (task) => {
        seen.push((await registry.lookup(task.operatorId))?.businessId ?? "");
        return "Hola, aquí estoy.";
      },
      now: () => NOW,
      log: (line) => lines.push(line),
    });
    expect(await chat.processAppChat()).toBe(true);
    expect(lines).toEqual([]);
    expect(seen).toEqual([businessId]);
    const page = await apiChat.history.page(businessId as string, operatorId, {
      limit: 10,
    });
    expect(page.messages.map((m) => [m.role, m.status ?? null])).toEqual([
      ["asistente", null],
      ["operadora", "done"],
    ]);
    expect(page.messages.find((m) => m.id === sent.id)?.status).toBe("done");
  });

  it("usuario de prueba con correo (D23): signup → confirmar → el worker contesta su primer mensaje", async () => {
    const workerAccounts = await worker.openAccountStore();
    const registry = createOperatorRegistry(
      new Map([["fija", "5215550000001"]]),
      workerAccounts,
    );
    await registry.refresh();

    // Api: POST /v1/auth/password de un usuario de prueba sin cuenta.
    const accounts = await api.openAccountStore();
    const sessions = await api.openAppSessionStore();
    const password = "clave-de-jurado-1";
    const email = "jurado@example.com";
    const login = await passwordLogin(
      {
        users: [
          {
            email,
            hash: await hashTestPassword(password, {
              N: 2 ** 14,
              r: 8,
              p: 1,
            }),
          },
        ],
        accounts,
        sessions,
        accountId: (e) => passwordAccountId(PLATFORM, e),
        resolve: async () => null,
      },
      { email, password },
      NOW,
    );
    expect(login).toMatchObject({ status: "ok", pair: { scope: "signup" } });
    const operatorId = passwordAccountId(PLATFORM, email);
    expect(await accounts.get(operatorId)).toMatchObject({
      status: "prospecto",
      phone: "",
    });

    const draft = await saveSignupDraft(accounts, operatorId, {
      name: "Jurado Prueba",
      clinic: "Consultorio Demo",
      priceMinor: 50_000,
      clabe: clabe("00218000000000002"),
      holder: "Jurado Prueba",
    });
    expect(draft.status).toBe("saved");
    const me = await confirmAppSignup({ accounts, sessions }, operatorId, NOW);
    const businessId = me !== "clabe_taken" ? me?.businessId : undefined;
    expect(businessId).toMatch(/^c[0-9a-f]{20}$/);
    const [session] = await sessions.list(operatorId, NOW);
    expect(session?.scope).toBe("operator");

    const apiChat = await api.openAppChat();
    const sent = await sendAppChatMessage({
      history: apiChat.history,
      queue: apiChat.queue,
      events: await api.openEventOutbox(),
      caller: {
        businessId: businessId as string,
        operatorId,
        sessionId: session?.id as string,
      },
      text: "hola",
      clientId: "cliente-correo",
      now: NOW,
    });

    expect(registry.has(operatorId)).toBe(false);
    const lines: string[] = [];
    const seen: string[] = [];
    const chat = composeAppChat({
      stores: await worker.openAppChat(),
      events: await worker.openEventOutbox(),
      appSessions: await worker.openAppSessionStore(),
      ...registryAccess(registry, PLATFORM),
      operation: async (task) => {
        seen.push((await registry.lookup(task.operatorId))?.businessId ?? "");
        return "Hola, aquí estoy.";
      },
      now: () => NOW,
      log: (line) => lines.push(line),
    });
    expect(await chat.processAppChat()).toBe(true);
    expect(lines).toEqual([]);
    expect(seen).toEqual([businessId]);
    const page = await apiChat.history.page(businessId as string, operatorId, {
      limit: 10,
    });
    expect(page.messages.find((m) => m.id === sent.id)?.status).toBe("done");

    // Segunda vez: la cuenta ya es activa → sesión operator.
    const again = await passwordLogin(
      {
        users: [
          {
            email,
            hash: await hashTestPassword(password, {
              N: 2 ** 14,
              r: 8,
              p: 1,
            }),
          },
        ],
        accounts,
        sessions,
        accountId: (e) => passwordAccountId(PLATFORM, e),
        resolve: async (id) => {
          const account = await accounts.get(id);
          return account?.status === "activa" ? { phone: "" } : null;
        },
      },
      { email, password },
      NOW,
    );
    expect(again).toMatchObject({
      status: "ok",
      pair: { scope: "operator" },
    });
  });

  it("usuario de prueba enlazado (D23): la marca la deja el login con Google de la dueña; entra a su cuenta y el worker contesta", async () => {
    const workerAccounts = await worker.openAccountStore();
    const registry = createOperatorRegistry(
      new Map([["fija", "5215550000001"]]),
      workerAccounts,
    );
    await registry.refresh();
    const webLogin = await api.openWebLoginStore();
    const accounts = await api.openAccountStore();
    const sessions = await api.openAppSessionStore();
    const owner = "duena@example.com";
    const judge = "jurado2@example.com";
    let linkedEmails: Record<string, string[]> = {
      [owner]: [testLoginLinkDigest(PLATFORM, judge)],
    };
    let pending = { state: "", nonce: "" };
    const provider = {
      clientId: CLIENT_ID,
      authorizeUrl: (p: { state: string; nonce: string }) => {
        pending = p;
        return "https://accounts.google.com/o/oauth2/v2/auth";
      },
      exchange: async () => ({
        iss: "https://accounts.google.com",
        aud: CLIENT_ID,
        exp: Math.floor(NOW.getTime() / 1000) + 600,
        nonce: pending.nonce,
        sub: "google-sub-duena",
        email: owner,
        email_verified: true,
      }),
    };
    const googleLogin = async () => {
      const { binding } = await startGoogleLogin({
        store: webLogin,
        provider,
        now: NOW,
      });
      return completeGoogleLogin({
        store: webLogin,
        provider,
        state: pending.state,
        binding,
        code: "codigo-de-google",
        hasOperator: (id) => registry.has(id),
        signup: {
          accounts,
          accountId: (sub) => googleAccountId(PLATFORM, sub),
          testLoginLinks: (email) => linkedEmails[email] ?? [],
        },
        now: NOW,
      });
    };
    const first = await googleLogin();
    expect(first).toMatchObject({ kind: "session", scope: "signup" });
    const ownerId = googleAccountId(PLATFORM, "google-sub-duena");
    const raw = await MongoClient.connect(dbUri);
    const doc = await raw
      .db()
      .collection("accounts")
      .findOne({ _id: ownerId as never });
    // Solo el digest, nunca correos.
    expect(doc?.testLoginLinks).toEqual([testLoginLinkDigest(PLATFORM, judge)]);
    expect(JSON.stringify(doc)).not.toContain("@");

    const hash = await hashTestPassword("clave-de-jurado-2", {
      N: 2 ** 14,
      r: 8,
      p: 1,
    });
    const resolve = async (id: string) => {
      const account = await accounts.get(id);
      return account?.status === "activa" && account.businessId
        ? { phone: "" }
        : null;
    };
    const linkedLogin = () =>
      passwordLogin(
        {
          users: [{ email: judge, hash, linkTo: owner }],
          accounts,
          sessions,
          accountId: (e) => passwordAccountId(PLATFORM, e),
          resolve,
          linked: async (user) =>
            (
              await accounts.findTestLoginLink?.(
                testLoginLinkDigest(PLATFORM, user.email),
              )
            )?.operatorId ?? null,
        },
        { email: judge, password: "clave-de-jurado-2" },
        NOW,
      );
    // La dueña no ha terminado el alta: no está lista y no se crea nada.
    expect(await linkedLogin()).toEqual({ status: "not_ready" });
    expect(await accounts.get(passwordAccountId(PLATFORM, judge))).toBeNull();

    await saveSignupDraft(accounts, ownerId, {
      name: "Dueña Demo",
      clinic: "Consultorio de la Dueña",
      priceMinor: 50_000,
      clabe: clabe("00218000000000003"),
      holder: "Dueña Demo",
    });
    const me = await confirmAppSignup({ accounts, sessions }, ownerId, NOW);
    const businessId = me !== "clabe_taken" ? me?.businessId : undefined;
    expect(businessId).toMatch(/^c[0-9a-f]{20}$/);

    expect(await linkedLogin()).toMatchObject({
      status: "ok",
      pair: { scope: "operator" },
    });
    const judgeSession = (await sessions.list(ownerId, NOW)).find(
      (s) => s.via === "password",
    );
    expect(judgeSession).toMatchObject({
      operatorId: ownerId,
      scope: "operator",
      label: "Usuario de prueba",
    });

    // Mensaje del chat desde la sesión del usuario de prueba.
    const apiChat = await api.openAppChat();
    const sent = await sendAppChatMessage({
      history: apiChat.history,
      queue: apiChat.queue,
      events: await api.openEventOutbox(),
      caller: {
        businessId: businessId as string,
        operatorId: ownerId,
        sessionId: judgeSession?.id as string,
      },
      text: "hola desde el jurado",
      clientId: "cliente-jurado",
      now: NOW,
    });
    const lines: string[] = [];
    const seen: string[] = [];
    const chat = composeAppChat({
      stores: await worker.openAppChat(),
      events: await worker.openEventOutbox(),
      appSessions: await worker.openAppSessionStore(),
      ...registryAccess(registry, PLATFORM),
      operation: async (task) => {
        seen.push((await registry.lookup(task.operatorId))?.businessId ?? "");
        return "Hola, aquí estoy.";
      },
      now: () => NOW,
      log: (line) => lines.push(line),
    });
    expect(await chat.processAppChat()).toBe(true);
    expect(lines).toEqual([]);
    expect(seen).toEqual([businessId]);
    const page = await apiChat.history.page(businessId as string, ownerId, {
      limit: 10,
    });
    expect(page.messages.find((m) => m.id === sent.id)?.status).toBe("done");

    // Quitar el enlace de la configuración: el siguiente login con Google de
    // la dueña borra la marca y el usuario de prueba ya no entra.
    linkedEmails = {};
    expect(await googleLogin()).toMatchObject({ scope: "operator" });
    const after = await raw
      .db()
      .collection("accounts")
      .findOne({ _id: ownerId as never });
    expect(after).not.toHaveProperty("testLoginLinks");
    await raw.close();
    expect(await linkedLogin()).toEqual({ status: "not_ready" });
  });
});
