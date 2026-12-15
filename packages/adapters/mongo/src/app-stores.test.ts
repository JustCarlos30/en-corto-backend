import { randomUUID } from "node:crypto";
import {
  APP_ACCESS_MS,
  APP_REFRESH_MS,
  OTP_MAX_ATTEMPTS,
  OTP_MS,
} from "@encorto/application";
import { type Db, MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDeviceStore } from "./app/devices.js";
import { openAppLimiter } from "./app/limiter.js";
import { openOtpStore } from "./app/otp.js";
import { openAppSessionStore } from "./app/sessions.js";

// Contra un Mongo real; sin MONGO_AUTH_TEST_URI (o MONGO_TEST_URI) se salta.
const uri = process.env.MONGO_AUTH_TEST_URI ?? process.env.MONGO_TEST_URI;
const now = new Date("2026-12-14T18:00:00Z");
const at = (ms: number) => new Date(now.getTime() + ms);
const h = (c: string) => c.repeat(64);

describe.skipIf(!uri)("stores de la app contra Mongo real", () => {
  let client: MongoClient;
  let db: Db;
  beforeAll(async () => {
    client = await MongoClient.connect(uri as string);
    db = client.db(`app_${randomUUID().slice(0, 8)}`);
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  const session = (
    scope: "signup" | "operator",
    access: string,
    refresh: string,
  ) => ({
    operatorId: "op-1",
    phone: "5512345678",
    scope,
    accessHash: h(access),
    refreshHash: h(refresh),
    now,
    accessExpiresAt: at(APP_ACCESS_MS),
    refreshExpiresAt: at(APP_REFRESH_MS),
  });

  it("abre, rota una vez y revoca la familia si el refresh vuelve", async () => {
    const sessions = await openAppSessionStore(db, "live");
    const id = await sessions.open(session("operator", "a", "b"));
    expect(await sessions.access(h("a"), now)).toMatchObject({
      id,
      scope: "operator",
    });
    expect(await sessions.access(h("a"), at(APP_ACCESS_MS))).toBeNull();
    const next = {
      accessHash: h("c"),
      refreshHash: h("d"),
      accessExpiresAt: at(2 * APP_ACCESS_MS),
      refreshExpiresAt: at(APP_REFRESH_MS + 60_000),
    };
    expect(await sessions.rotate(h("b"), next, at(1000))).toMatchObject({
      status: "rotated",
      session: { id },
    });
    expect(await sessions.access(h("a"), at(1000))).toBeNull();
    expect(await sessions.access(h("c"), at(1000))).not.toBeNull();
    // El refresh viejo vuelve: posible robo, se cae toda la familia.
    expect(
      (
        await sessions.rotate(
          h("b"),
          { ...next, accessHash: h("e"), refreshHash: h("f") },
          at(2000),
        )
      ).status,
    ).toBe("reused");
    expect(await sessions.access(h("c"), at(2000))).toBeNull();
    expect(
      (
        await sessions.rotate(
          h("d"),
          { ...next, accessHash: h("e"), refreshHash: h("f") },
          at(3000),
        )
      ).status,
    ).toBe("invalid");
    expect((await sessions.rotate(h("9"), next, at(3000))).status).toBe(
      "invalid",
    );
  });

  it("lista sin digests, revoca solo lo propio y promueve signup", async () => {
    const sessions = await openAppSessionStore(db, "preview");
    const mine = await sessions.open(session("signup", "1", "2"));
    const other = await sessions.open({
      ...session("signup", "3", "4"),
      operatorId: "op-2",
    });
    const list = await sessions.list("op-1", now);
    expect(list.map((s) => s.id)).toEqual([mine]);
    expect(list[0]).not.toHaveProperty("accessHash");
    expect(await sessions.revoke(other, "op-1", now)).toBe("none");
    await sessions.promote("op-1", now);
    expect((await sessions.access(h("1"), now))?.scope).toBe("operator");
    expect((await sessions.access(h("3"), now))?.scope).toBe("signup");
    expect(await sessions.revoke(mine, "op-1", now)).toBe("revoked");
    expect(await sessions.access(h("1"), now)).toBeNull();
    expect(await sessions.revoke(mine, "op-1", now)).toBe("none");
  });

  it("OTP: reenvío, reclamo único, intentos y consumo", async () => {
    const otp = await openOtpStore(db, "live");
    const first = await otp.request("5511112222", now);
    expect(first.status).toBe("queued");
    expect(await otp.request("5511112222", at(10_000))).toEqual({
      status: "throttled",
      retryAfterSeconds: 50,
    });
    const claimed = await otp.claim(at(1000));
    expect(claimed).toMatchObject({ phone: "5511112222" });
    expect(await otp.claim(at(1000))).toBeNull();
    if (!claimed || first.status !== "queued") throw new Error();
    expect(claimed.requestId).toBe(first.requestId);
    expect(
      await otp.issue(
        claimed.requestId,
        h("a"),
        at(1000),
        at(1000 + OTP_MS + 1),
      ),
    ).toBe(false);
    expect(
      await otp.issue(claimed.requestId, h("a"), at(1000), at(1000 + OTP_MS)),
    ).toBe(true);
    expect(await otp.verify("5511112222", h("b"), at(2000))).toEqual({
      status: "invalid",
      attemptsLeft: OTP_MAX_ATTEMPTS - 1,
    });
    expect(await otp.verify("5511112222", h("a"), at(3000))).toEqual({
      status: "ok",
    });
    // Un código sirve una sola vez.
    expect((await otp.verify("5511112222", h("a"), at(3000))).status).toBe(
      "expired",
    );

    // Un código nuevo invalida el anterior; 5 fallos lo bloquean.
    const again = await otp.request("5511112222", at(61_000));
    if (again.status !== "queued") throw new Error();
    expect(
      await otp.issue(again.requestId, h("c"), at(61_000), at(61_000 + OTP_MS)),
    ).toBe(true);
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i++)
      await otp.verify("5511112222", h("d"), at(62_000));
    expect(await otp.verify("5511112222", h("c"), at(62_000))).toEqual({
      status: "locked",
    });
    expect(
      (await otp.verify("5511112222", h("c"), at(61_000 + OTP_MS))).status,
    ).toBe("expired");
    // El worker no manda pedidos viejos.
    await otp.request("5533334444", now);
    expect(await otp.claim(at(120_000))).toBeNull();
  });

  it("dispositivos: idempotente por token, por sesión y preferencias", async () => {
    const devices = await openDeviceStore(db, "live");
    const token = "ExponentPushToken[abcdefghij123]";
    const one = await devices.register({
      operatorId: "op-1",
      businessId: "c1",
      platform: "ios",
      expoToken: token,
      sessionId: "s1",
      now,
    });
    const moved = await devices.register({
      operatorId: "op-2",
      businessId: "c1",
      platform: "ios",
      expoToken: token,
      now: at(1),
    });
    expect(moved.id).toBe(one.id);
    expect(moved.operatorId).toBe("op-2");
    expect(moved.sessionId).toBeUndefined();
    expect(await devices.forEvent("c1", "op-1")).toEqual([]);
    expect((await devices.forEvent("c1")).length).toBe(1);
    expect(await devices.remove("op-1", one.id)).toBe("none");
    expect(await devices.remove("op-2", one.id)).toBe("removed");
    await devices.register({
      operatorId: "op-1",
      businessId: "c1",
      platform: "android",
      expoToken: token,
      sessionId: "s9",
      now,
    });
    await devices.removeForSession("s9");
    expect(await devices.forEvent("c1")).toEqual([]);
    // Sin REMOVE en Atlas: quitar marca y el TTL purga; reactivar con register.
    const raw = await db
      .collection("app_devices")
      .findOne({ _id: one.id } as never);
    expect(raw?.removedAt).toBeInstanceOf(Date);
    expect(raw?.purgeAt).toBeInstanceOf(Date);
    expect(await devices.remove("op-1", one.id)).toBe("none");
    await devices.register({
      operatorId: "op-1",
      businessId: "c1",
      platform: "android",
      expoToken: token,
      now,
    });
    expect((await devices.forEvent("c1", "op-1")).length).toBe(1);
    await devices.invalidate(token);
    expect(await devices.forEvent("c1")).toEqual([]);
    const indexes = await db.collection("app_devices").indexes();
    expect(indexes.find((i) => i.key.purgeAt === 1)?.expireAfterSeconds).toBe(
      0,
    );

    expect(await devices.preferences("op-1")).toEqual({
      paymentVerified: true,
      planCreated: true,
      chatMessage: true,
      chargeUpdated: false,
      patientAlert: true,
    });
    expect(
      await devices.savePreferences("op-1", { chargeUpdated: true }),
    ).toMatchObject({ chargeUpdated: true, paymentVerified: true });
    expect((await devices.preferences("op-1")).chargeUpdated).toBe(true);
  });

  it("topes: ventanas por bucket y llave en HMAC", async () => {
    const limit = await openAppLimiter(db, "live", "s".repeat(32));
    expect(await limit("otp.phone", "5511112222", now)).toBe(0);
    expect(await limit("otp.phone", "5511112222", at(1000))).toBe(59);
    expect(await limit("otp.phone", "5599998888", at(1000))).toBe(0);
    // Pasada la ventana del minuto vuelve a poder (hasta 5 por hora).
    expect(await limit("otp.phone", "5511112222", at(60_000))).toBe(0);
    const docs = await db.collection("app_rate_limits").find().toArray();
    expect(JSON.stringify(docs)).not.toContain("5511112222");
  });
});
