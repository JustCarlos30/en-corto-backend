import {
  type Charge,
  type PaymentGateway,
  reconcilePayment,
} from "@encorto/application";
import { afterAll, describe, expect, it } from "vitest";
import { connectTemplateStore } from "./index.js";

// QR pagado sin metadata de vuelta, contra un Mongo real (MONGO_TEST_URI). Sin él se salta.
const uri = process.env.MONGO_TEST_URI;
const now = new Date("2026-12-10T18:00:00Z");
const business = "c0123456789abcdef0456";

describe.skipIf(!uri)(
  "QR payment webhook without metadata (live Mongo)",
  async () => {
    const mongo = uri
      ? await connectTemplateStore(uri, {
          businessId: "platform",
          mode: "preview",
        })
      : undefined;
    afterAll(() => mongo?.close());

    it("finds the owner and the charge by the stored QR id and verifies only with a PAID lookup", async () => {
      if (!mongo) throw new Error();
      const store = await mongo.forBusiness(business).openPaymentStore();
      const id = `q${Date.now().toString(16).padStart(15, "0")}`.slice(0, 16);
      const qrId = `qr${id.slice(-10)}`;
      const transactionId = `01M3QR8H0RH0XB${id.slice(-12).toUpperCase()}`;
      const charge: Charge = {
        id,
        operatorId: "op-qr",
        patient: {
          alias: "Ana",
          phone: "5500000002",
          consent: true,
          reminders: true,
        },
        amountMinor: 55000,
        concept: "Consulta",
        appointmentAt: "2026-12-11T17:00-06:00",
        createdAt: now.toISOString(),
        draftExpiresAt: new Date(now.getTime() + 600_000).toISOString(),
        status: "draft",
        attendance: "scheduled",
        payMethod: "qr",
      };
      await store.draft(charge);
      await store.approve(id, "op-qr", now);
      await store.creationResult(id, { status: "accepted", qrId }, now);
      // Aviso firmado de pey sin externalMetadata.chargeId.
      const event = {
        id: `evt-${id}`,
        transactionId,
        amountMinor: 55000,
        apiKeyId: "",
        bankAccountId: "",
        datePaid: 1,
        codiQrId: qrId,
      };
      expect(await mongo.chargeOwner(event)).toBe(business);
      expect(await mongo.chargeAccount(event)).toEqual({
        businessId: business,
        operatorId: "op-qr",
      });
      expect((await store.findEventCharge(event))?.id).toBe(id);
      expect(
        await mongo.chargeOwner({ ...event, codiQrId: "otroqr0000" }),
      ).toBe(undefined);
      expect(await store.receive(event, now)).toBe("queued");
      // Consulta PENDING: no acredita, se reintenta.
      const lookup = { status: "PENDING" as "PENDING" | "PAID" };
      const gateway: PaymentGateway = {
        create: async () => ({ status: "rejected" }),
        get: async (tx) =>
          tx === transactionId
            ? {
                id: tx,
                amountMinor: 55000,
                status: lookup.status,
                currency: "MXN",
                paymentMethod: "CODI",
                payableType: "API_CODI_QR",
              }
            : null,
      };
      expect(await reconcilePayment(store, gateway, now)).toBe(true);
      expect((await store.get(id))?.status).toBe("pending");
      // Consulta PAID con el mismo monto y tipo QR: verificado.
      lookup.status = "PAID";
      const later = new Date(now.getTime() + 120_000);
      expect(await reconcilePayment(store, gateway, later)).toBe(true);
      expect(await store.get(id)).toMatchObject({
        status: "verified",
        transactionId,
      });
    });
  },
);
