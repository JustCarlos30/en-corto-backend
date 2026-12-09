import type {
  Charge,
  Patient,
  PaymentEvent,
  PaymentStore,
  TestMode,
} from "@yacayo/application";
import { type Db, MongoServerError } from "mongodb";

type Scope = { businessId: string; mode: TestMode };
type ChargeDoc = Charge &
  Scope & {
    _id: string;
    transactionKey?: string;
    nextCheck?: Date;
    evidenceKey?: string;
  };
type EventDoc = PaymentEvent &
  Scope & {
    _id: string;
    status: string;
    dueAt: Date;
    attempts: number;
    receivedAt: Date;
  };
type PatientDoc = Patient &
  Scope & {
    _id: string;
    operatorId: string;
    updatedAt: Date;
    aliasKey: string;
  };
const options = { writeConcern: { w: "majority" as const }, timeoutMS: 2000 };
const normalize = (v: string) =>
  v.normalize("NFKD").replace(/\p{M}/gu, "").trim().toLowerCase();
const duplicate = (error: unknown) =>
  error instanceof MongoServerError && error.code === 11000;

export async function openPaymentStore(
  db: Db,
  scope: Scope,
): Promise<PaymentStore> {
  const charges = db.collection<ChargeDoc>("payment_charges");
  const events = db.collection<EventDoc>("payment_events");
  const patients = db.collection<PatientDoc>("payment_patients");
  const grants = db.collection("business_auth_requests");
  const key = (id: string) =>
    JSON.stringify([scope.businessId, scope.mode, id]);
  await Promise.all([
    charges.createIndex(
      { businessId: 1, mode: 1, transactionKey: 1 },
      {
        unique: true,
        partialFilterExpression: { transactionKey: { $type: "string" } },
      },
    ),
    charges.createIndex(
      { businessId: 1, mode: 1, evidenceKey: 1 },
      {
        unique: true,
        partialFilterExpression: { evidenceKey: { $type: "string" } },
      },
    ),
    charges.createIndex({ businessId: 1, mode: 1, status: 1, nextCheck: 1 }),
    charges.createIndex({
      businessId: 1,
      mode: 1,
      reminderState: 1,
      reminderAt: 1,
    }),
    charges.createIndex({ businessId: 1, mode: 1, notification: 1 }),
    events.createIndex({ businessId: 1, mode: 1, status: 1, dueAt: 1 }),
    events.createIndex({ businessId: 1, mode: 1, transactionId: 1 }),
    patients.createIndex({ businessId: 1, mode: 1, aliasKey: 1 }),
  ]);
  const store: PaymentStore = {
    async savePatient(patient, operatorId, now) {
      if (
        !/^\d{10}$/.test(patient.phone) ||
        !patient.alias ||
        patient.alias.length > 80
      )
        throw new Error("Invalid patient");
      await patients.updateOne(
        { _id: key(patient.phone), ...scope },
        {
          $set: {
            ...patient,
            ...scope,
            aliasKey: normalize(patient.alias),
            operatorId,
            updatedAt: now,
          },
        },
        { ...options, upsert: true },
      );
    },
    async patients(query) {
      return patients
        .find({
          ...scope,
          ...(/^\d{10}$/.test(query)
            ? { phone: query }
            : { aliasKey: normalize(query) }),
        })
        .limit(21)
        .toArray();
    },
    async optOut(phone, now) {
      await patients.updateOne(
        { ...scope, phone },
        { $set: { consent: false, reminders: false, updatedAt: now } },
        options,
      );
    },
    async draft(charge) {
      try {
        await charges.insertOne(
          { ...charge, ...scope, _id: key(charge.id) },
          options,
        );
      } catch (error) {
        if (!duplicate(error)) throw error;
      }
    },
    async get(id) {
      return charges.findOne({ _id: key(id), ...scope });
    },
    async list(filter) {
      return charges
        .find({
          ...scope,
          ...(filter.day
            ? {
                appointmentAt: { $gte: filter.day, $lt: `${filter.day}\uffff` },
              }
            : {}),
          ...(filter.phone ? { "patient.phone": filter.phone } : {}),
        })
        .sort({ appointmentAt: -1, _id: 1 })
        .limit(100)
        .toArray();
    },
    async approve(id, operatorId, now) {
      return charges.findOneAndUpdate(
        {
          _id: key(id),
          ...scope,
          operatorId,
          status: "draft",
          draftExpiresAt: { $gt: now.toISOString() },
        },
        {
          $set: {
            status: "sending",
            approvedAt: now.toISOString(),
            expiresAt: new Date(now.getTime() + 600_000).toISOString(),
          },
        },
        { ...options, returnDocument: "after", includeResultMetadata: false },
      );
    },
    async cancel(id, operatorId) {
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope, operatorId, status: "draft" },
            { $set: { status: "cancelled", attendance: "cancelled" } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async creationResult(id, result, now) {
      await charges.updateOne(
        { _id: key(id), ...scope, status: "sending" },
        {
          $set:
            result.status === "accepted"
              ? {
                  status: "pending",
                  transactionId: result.transactionId,
                  transactionKey: result.transactionId,
                  codiId: result.codiId,
                  nextCheck: new Date(now.getTime() + 660_000),
                }
              : { status: result.status },
        },
        options,
      );
    },
    async receive(event, now) {
      try {
        await events.insertOne(
          {
            ...event,
            ...scope,
            _id: key(event.id),
            status: "queued",
            dueAt: now,
            attempts: 0,
            receivedAt: now,
          },
          options,
        );
        return "queued";
      } catch (error) {
        if (duplicate(error)) return "duplicate";
        throw error;
      }
    },
    async nextEvent(now) {
      return events.findOneAndUpdate(
        {
          ...scope,
          status: { $in: ["queued", "retry", "processing"] },
          dueAt: { $lte: now },
          attempts: { $lt: 20 },
        },
        {
          $set: {
            status: "processing",
            dueAt: new Date(now.getTime() + 60_000),
          },
          $inc: { attempts: 1 },
        },
        {
          ...options,
          sort: { dueAt: 1, _id: 1 },
          returnDocument: "after",
          includeResultMetadata: false,
        },
      );
    },
    async findEventCharge(event) {
      const byTransaction = await charges.findOne({
        ...scope,
        transactionId: event.transactionId,
      });
      if (byTransaction) return byTransaction;
      return event.chargeId
        ? charges.findOne({
            ...scope,
            _id: key(event.chargeId),
            status: { $in: ["sending", "unknown"] },
            approvedAt: { $type: "string" },
          })
        : null;
    },
    async eventResult(id, status, now) {
      const event = await events.findOne({ ...scope, _id: key(id) });
      await events.updateOne(
        { ...scope, _id: key(id) },
        {
          $set: {
            status:
              status === "retry" && (event?.attempts ?? 20) >= 20
                ? "review"
                : status,
            dueAt: new Date(now.getTime() + 60_000),
          },
        },
        options,
      );
    },
    async settle(charge, event, now) {
      return (
        (
          await charges.updateOne(
            {
              _id: key(charge.id),
              ...scope,
              status: { $in: ["sending", "pending", "unknown", "expired"] },
              approvedAt: { $type: "string" },
              $or: [
                { transactionId: event.transactionId },
                { transactionId: { $exists: false } },
              ],
            },
            {
              $set: {
                status: "verified",
                transactionId: event.transactionId,
                transactionKey: event.transactionId,
                verifiedAt: now.toISOString(),
                notification: "queued",
              },
            },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async expiring(now) {
      const result = await charges
        .find({
          ...scope,
          status: "pending",
          expiresAt: { $lt: new Date(now.getTime() - 60_000).toISOString() },
          nextCheck: { $lte: now },
        })
        .limit(10)
        .toArray();
      for (const charge of result)
        await charges.updateOne(
          { _id: charge._id, ...scope },
          { $set: { nextCheck: new Date(now.getTime() + 60_000) } },
          options,
        );
      return result;
    },
    async expire(id, now) {
      await charges.updateOne(
        {
          _id: key(id),
          ...scope,
          status: "pending",
          expiresAt: { $lt: now.toISOString() },
        },
        { $set: { status: "expired" } },
        options,
      );
    },
    async canNotify(operatorId, now) {
      return !!(await grants.findOne(
        {
          ...scope,
          operatorId,
          status: "active",
          sessionExpiresAt: { $gt: now },
          purgeAt: { $gt: now },
        },
        { projection: { _id: 1 } },
      ));
    },
    async notification(now) {
      const candidates = await charges
        .find({ ...scope, status: "verified", notification: "queued" })
        .limit(20)
        .toArray();
      for (const charge of candidates) {
        if (!(await store.canNotify(charge.operatorId, now))) continue;
        const result = await charges.findOneAndUpdate(
          { _id: charge._id, ...scope, notification: "queued" },
          { $set: { notification: "sending" } },
          { ...options, returnDocument: "after", includeResultMetadata: false },
        );
        if (result) return result;
      }
      return null;
    },
    async finishNotification(id, status) {
      await charges.updateOne(
        { _id: key(id), ...scope, notification: "sending" },
        { $set: { notification: status } },
        options,
      );
    },
    async scheduleReminder(id, at) {
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              status: "pending",
              reminderState: { $exists: false },
            },
            { $set: { reminderAt: at, reminderState: "queued" } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async reminders(now) {
      return charges
        .find({
          ...scope,
          status: "pending",
          reminderState: "queued",
          reminderAt: { $lte: now.toISOString() },
        })
        .limit(20)
        .toArray();
    },
    async claimReminder(id, now) {
      return (
        (
          await charges.updateOne(
            {
              _id: key(id),
              ...scope,
              status: "pending",
              reminderState: "queued",
              reminderAt: { $lte: now.toISOString() },
            },
            { $set: { reminderState: "sending" } },
            options,
          )
        ).modifiedCount === 1
      );
    },
    async finishReminder(id, status) {
      await charges.updateOne(
        { _id: key(id), ...scope, reminderState: "sending" },
        { $set: { reminderState: status } },
        options,
      );
    },
    async attendance(id, value) {
      return (
        (
          await charges.updateOne(
            { _id: key(id), ...scope },
            { $set: { attendance: value } },
            options,
          )
        ).matchedCount === 1
      );
    },
    async evidenceEvent(id) {
      const charge = await store.get(id);
      return charge?.status === "verified" && charge.transactionId
        ? events.findOne({
            ...scope,
            transactionId: charge.transactionId,
            status: "done",
          })
        : null;
    },
    async recheck(id, now) {
      const charge = await store.get(id);
      if (!charge) return;
      await events.updateMany(
        {
          ...scope,
          status: { $in: ["review", "retry"] },
          $or: [
            { chargeId: id },
            ...(charge.transactionId
              ? [{ transactionId: charge.transactionId }]
              : []),
          ],
        },
        { $set: { status: "queued", attempts: 0, dueAt: now } },
        options,
      );
    },
    async attachEvidence(id, evidence) {
      try {
        const result = await charges.updateOne(
          {
            _id: key(id),
            ...scope,
            status: "verified",
            evidenceKey: { $exists: false },
          },
          { $set: { evidence, evidenceKey: evidence.cdaSha256 } },
          options,
        );
        return result.modifiedCount === 1 ? "attached" : "unavailable";
      } catch (error) {
        if (duplicate(error)) return "duplicate";
        throw error;
      }
    },
  };
  return store;
}
