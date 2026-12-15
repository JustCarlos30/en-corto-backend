import { randomUUID } from "node:crypto";
import type {
  AppSession,
  AppSessionAccess,
  AppSessionScope,
  AppSessionStore,
  TestMode,
} from "@encorto/application";
import type { Db } from "mongodb";

// Sesiones de la app (docs/api/DECISIONS.md, D1). Un documento por familia
// (inicio de sesión); cada rotación cambia sus digests en el mismo documento
// y guarda el refresh canjeado en `usedRefresh` para detectar reuso. Solo
// digests SHA-256: nunca el token en claro.

type SessionDoc = {
  _id: string;
  mode: TestMode;
  familyId: string;
  operatorId: string;
  phone: string;
  scope: AppSessionScope;
  label?: string;
  accessHash: string;
  refreshHash: string;
  /** Refresh ya canjeados (los últimos USED_KEEP), para revocar por reuso. */
  usedRefresh: string[];
  createdAt: Date;
  lastUsedAt: Date;
  accessExpiresAt: Date;
  /** TTL: la familia desaparece cuando vence su último refresh. */
  refreshExpiresAt: Date;
  revokedAt?: Date;
};

const DIGEST = /^[a-f0-9]{64}$/;
const USED_KEEP = 50;
/** No escribe `lastUsedAt` en cada petición: basta con minutos. */
const TOUCH_MS = 5 * 60_000;
const timeoutMS = 2_000;
const options = { writeConcern: { w: "majority" as const }, timeoutMS };

const toSession = (d: SessionDoc): AppSession => ({
  id: d._id,
  familyId: d.familyId,
  operatorId: d.operatorId,
  phone: d.phone,
  scope: d.scope,
  ...(d.label ? { label: d.label } : {}),
  createdAt: d.createdAt.toISOString(),
  lastUsedAt: d.lastUsedAt.toISOString(),
  accessExpiresAt: d.accessExpiresAt.toISOString(),
  refreshExpiresAt: d.refreshExpiresAt.toISOString(),
  ...(d.revokedAt ? { revokedAt: d.revokedAt.toISOString() } : {}),
});

const toAccess = (d: SessionDoc): AppSessionAccess => ({
  id: d._id,
  operatorId: d.operatorId,
  phone: d.phone,
  scope: d.scope,
});

export async function openAppSessionStore(
  db: Db,
  mode: TestMode,
): Promise<AppSessionStore> {
  const sessions = db.collection<SessionDoc>("app_sessions");
  await Promise.all([
    sessions.createIndex({ accessHash: 1 }, { unique: true, timeoutMS }),
    sessions.createIndex({ refreshHash: 1 }, { unique: true, timeoutMS }),
    sessions.createIndex({ usedRefresh: 1 }, { timeoutMS }),
    sessions.createIndex(
      { mode: 1, operatorId: 1, createdAt: -1 },
      { timeoutMS },
    ),
    sessions.createIndex(
      { refreshExpiresAt: 1 },
      { expireAfterSeconds: 0, timeoutMS },
    ),
  ]);
  return {
    async open(s) {
      if (
        !DIGEST.test(s.accessHash) ||
        !DIGEST.test(s.refreshHash) ||
        !s.operatorId ||
        // "" = entró con Google sin teléfono verificado (D19).
        (s.phone !== "" && !/^\d{10}$/.test(s.phone)) ||
        s.accessExpiresAt <= s.now ||
        s.refreshExpiresAt <= s.now
      )
        throw new Error("Invalid app session");
      const id = randomUUID();
      await sessions.insertOne(
        {
          _id: id,
          mode,
          familyId: id,
          operatorId: s.operatorId,
          phone: s.phone,
          scope: s.scope,
          ...(s.label ? { label: s.label.slice(0, 60) } : {}),
          accessHash: s.accessHash,
          refreshHash: s.refreshHash,
          usedRefresh: [],
          createdAt: s.now,
          lastUsedAt: s.now,
          accessExpiresAt: s.accessExpiresAt,
          refreshExpiresAt: s.refreshExpiresAt,
        },
        options,
      );
      return id;
    },
    async access(accessHash, now) {
      if (!DIGEST.test(accessHash)) return null;
      const doc = await sessions.findOne(
        {
          mode,
          accessHash,
          revokedAt: { $exists: false },
          accessExpiresAt: { $gt: now },
        },
        { timeoutMS },
      );
      if (!doc) return null;
      if (now.getTime() - doc.lastUsedAt.getTime() > TOUCH_MS)
        await sessions
          .updateOne(
            { _id: doc._id, lastUsedAt: { $lt: now } },
            { $set: { lastUsedAt: now } },
            { timeoutMS },
          )
          .catch(() => undefined);
      return toAccess(doc);
    },
    async rotate(refreshHash, next, now) {
      if (
        !DIGEST.test(refreshHash) ||
        !DIGEST.test(next.accessHash) ||
        !DIGEST.test(next.refreshHash)
      )
        return { status: "invalid" };
      // Un solo canje gana: el filtro exige el refresh vigente.
      const doc = await sessions.findOneAndUpdate(
        {
          mode,
          refreshHash,
          revokedAt: { $exists: false },
          refreshExpiresAt: { $gt: now },
        },
        {
          $set: {
            accessHash: next.accessHash,
            refreshHash: next.refreshHash,
            accessExpiresAt: next.accessExpiresAt,
            refreshExpiresAt: next.refreshExpiresAt,
            lastUsedAt: now,
          },
          $push: { usedRefresh: { $each: [refreshHash], $slice: -USED_KEEP } },
        },
        { ...options, returnDocument: "after" },
      );
      if (doc) return { status: "rotated", session: toAccess(doc) };
      // ¿Un refresh ya canjeado? Posible robo: se revoca toda la familia.
      const reused = await sessions.findOne(
        { mode, usedRefresh: refreshHash },
        { timeoutMS, projection: { familyId: 1 } },
      );
      if (!reused) return { status: "invalid" };
      await sessions.updateMany(
        { mode, familyId: reused.familyId, revokedAt: { $exists: false } },
        { $set: { revokedAt: now } },
        options,
      );
      return { status: "reused" };
    },
    async list(operatorId, now) {
      const docs = await sessions
        .find(
          {
            mode,
            operatorId,
            revokedAt: { $exists: false },
            refreshExpiresAt: { $gt: now },
          },
          {
            timeoutMS,
            projection: { accessHash: 0, refreshHash: 0, usedRefresh: 0 },
          },
        )
        .sort({ createdAt: -1 })
        .limit(50)
        .toArray();
      return docs.map(toSession);
    },
    async revoke(sessionId, operatorId, now) {
      const doc = await sessions.findOne(
        { _id: sessionId, mode, operatorId, revokedAt: { $exists: false } },
        { timeoutMS, projection: { familyId: 1 } },
      );
      if (!doc) return "none";
      const result = await sessions.updateMany(
        { mode, familyId: doc.familyId, revokedAt: { $exists: false } },
        { $set: { revokedAt: now } },
        options,
      );
      return result.modifiedCount > 0 ? "revoked" : "none";
    },
    async promote(operatorId) {
      await sessions.updateMany(
        { mode, operatorId, scope: "signup", revokedAt: { $exists: false } },
        { $set: { scope: "operator" } },
        options,
      );
    },
  };
}
