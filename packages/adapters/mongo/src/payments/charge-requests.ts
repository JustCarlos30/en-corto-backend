import { randomUUID } from "node:crypto";
import type {
  ChargeRequest,
  ChargeRequestQueue,
  ChargeRequestResult,
  ChargeRequestWorker,
} from "@encorto/application";
import type { Db } from "mongodb";
import { duplicate, options, type Scope } from "./documents.js";

// Pedidos de la app sobre cobros (`app_charge_requests`, API v1). El api solo
// encola y consulta; el worker reclama, ejecuta en `payment_charges` y cierra.
// Así el rol del api nunca necesita escribir cobros.

type RequestDoc = Scope & {
  _id: string;
  kind: "cancel";
  chargeId: string;
  operatorId: string;
  status: "queued" | "processing" | "done";
  result?: ChargeRequestResult;
  /** Llave de idempotencia mientras el pedido está abierto. */
  openKey?: string;
  claimUntil?: Date;
  createdAt: Date;
  updatedAt: Date;
  /** TTL: el pedido se borra solo a los 7 días. */
  purgeAt: Date;
};

const read = { timeoutMS: 2000 };
/** Un pedido reclamado y no cerrado vuelve a la cola tras este tiempo. */
const LEASE_MS = 60_000;
const RETENTION_MS = 7 * 86_400_000;

const toRequest = (d: RequestDoc): ChargeRequest => ({
  id: d._id,
  kind: d.kind,
  chargeId: d.chargeId,
  operatorId: d.operatorId,
  status: d.status,
  ...(d.result ? { result: d.result } : {}),
  createdAt: d.createdAt.toISOString(),
});

export async function openChargeRequests(
  db: Db,
  scope: Scope,
): Promise<ChargeRequestQueue & ChargeRequestWorker> {
  const requests = db.collection<RequestDoc>("app_charge_requests");
  await Promise.all([
    requests.createIndex(
      { businessId: 1, mode: 1, openKey: 1 },
      {
        unique: true,
        partialFilterExpression: { openKey: { $type: "string" } },
        timeoutMS: 2000,
      },
    ),
    requests.createIndex(
      { businessId: 1, mode: 1, status: 1, claimUntil: 1 },
      { timeoutMS: 2000 },
    ),
    requests.createIndex(
      { purgeAt: 1 },
      { expireAfterSeconds: 0, timeoutMS: 2000 },
    ),
  ]);
  return {
    async enqueueCancel({ chargeId, operatorId, now }) {
      const openKey = JSON.stringify(["cancel", chargeId, operatorId]);
      const doc: RequestDoc = {
        ...scope,
        _id: randomUUID(),
        kind: "cancel",
        chargeId,
        operatorId,
        status: "queued",
        openKey,
        createdAt: now,
        updatedAt: now,
        purgeAt: new Date(now.getTime() + RETENTION_MS),
      };
      try {
        await requests.insertOne(doc, options);
        return toRequest(doc);
      } catch (error) {
        if (!duplicate(error)) throw error;
        const open = await requests.findOne({ ...scope, openKey }, read);
        if (!open) throw error;
        return toRequest(open);
      }
    },
    async get(id) {
      const doc = await requests.findOne({ ...scope, _id: id }, read);
      return doc ? toRequest(doc) : null;
    },
    async claim(now) {
      const doc = await requests.findOneAndUpdate(
        {
          ...scope,
          $or: [
            { status: "queued" },
            { status: "processing", claimUntil: { $lte: now } },
          ],
        },
        {
          $set: {
            status: "processing",
            claimUntil: new Date(now.getTime() + LEASE_MS),
            updatedAt: now,
          },
        },
        { sort: { createdAt: 1 }, returnDocument: "after", ...options },
      );
      return doc ? toRequest(doc) : null;
    },
    async finish(id, result, now) {
      await requests.updateOne(
        { ...scope, _id: id, status: "processing" },
        {
          $set: { status: "done", result, updatedAt: now },
          $unset: { openKey: "", claimUntil: "" },
        },
        options,
      );
    },
  };
}
