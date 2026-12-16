import { describe, expect, it, vi } from "vitest";
import {
  type Account,
  type AccountProfile,
  type AppProfileStore,
  appMe,
  appPatientDetail,
  type Charge,
  importAppPatients,
  listAppPatients,
  listVerifiedPayments,
  maskClabe,
  type PatientDirectory,
  type PaymentHistory,
  patchProfile,
  paymentCursor,
  readPaymentCursor,
  toAppCharge,
  updateAppProfile,
} from "./index.js";

const now = new Date("2026-12-14T18:00:00Z");
const ID = "65a1b2c3d4e5f6a7b8c9d0e1";

const charge = (over: Partial<Charge> = {}): Charge => ({
  id: "abcdef0123456789",
  operatorId: "op-1",
  patient: {
    alias: "Ana",
    phone: "5512345678",
    consent: true,
    reminders: true,
  },
  amountMinor: 50_000,
  concept: "Consulta",
  appointmentAt: "2026-12-15T10:00:00-06:00",
  createdAt: "2026-12-14T10:00:00.000Z",
  draftExpiresAt: "2026-12-14T10:10:00.000Z",
  status: "pending",
  attendance: "scheduled",
  ...over,
});

describe("pacientes v1", () => {
  it("guarda con la validación del panel e ignora repetidos de la lista", async () => {
    const savePatient = vi.fn(async () => undefined);
    const result = await importAppPatients(
      { savePatient },
      "op-1",
      {
        patients: [
          { alias: " Ana  López ", phone: "+52 55 1234 5678", consent: true },
          { alias: "Ana otra vez", phone: "5512345678", consent: false },
          { alias: "Luis", phone: "5587654321", consent: false },
        ],
      },
      now,
    );
    expect(result).toEqual({ saved: 2, skipped: 1 });
    expect(savePatient).toHaveBeenCalledWith(
      {
        alias: "Ana López",
        phone: "5512345678",
        consent: true,
        reminders: true,
      },
      "op-1",
      now,
    );
  });

  it("no guarda nada si una fila falla o trae campos de más", async () => {
    const savePatient = vi.fn(async () => undefined);
    for (const patients of [
      [
        { alias: "Ana", phone: "5512345678", consent: true },
        { alias: "Luis", phone: "123", consent: true },
      ],
      [{ alias: "Ana", phone: "5512345678", consent: true, extra: 1 }],
      [{ alias: "Ana", phone: "5512345678" }],
      [],
    ]) {
      const result = await importAppPatients(
        { savePatient },
        "op-1",
        { patients },
        now,
      );
      expect(result).toHaveProperty("error");
    }
    expect(
      await importAppPatients({ savePatient }, "op-1", { otra: [] }, now),
    ).toHaveProperty("error");
    expect(savePatient).not.toHaveBeenCalled();
  });

  it("valida q y cursor antes de consultar", async () => {
    const page = vi.fn<PatientDirectory["page"]>(async () => ({
      items: [],
      next: null,
    }));
    const directory = { page } as unknown as PatientDirectory;
    for (const [q, cursor] of [
      ["a".repeat(81), null],
      [null, "5512345678"],
    ] as const)
      expect(await listAppPatients(directory, { q, cursor, limit: 10 })).toBe(
        "invalid",
      );
    expect(page).not.toHaveBeenCalled();
    page.mockResolvedValueOnce(null);
    expect(
      await listAppPatients(directory, { q: null, cursor: ID, limit: 10 }),
    ).toBe("invalid");
    page.mockResolvedValueOnce({
      items: [
        {
          id: ID,
          alias: "Ana",
          phone: "5512345678",
          consent: true,
          reminders: false,
        },
      ],
      next: ID,
    });
    expect(
      await listAppPatients(directory, { q: " ana ", cursor: null, limit: 1 }),
    ).toEqual({
      items: [
        {
          id: ID,
          alias: "Ana",
          phone: "5512345678",
          consent: true,
          reminders: false,
        },
      ],
      nextCursor: ID,
    });
    expect(page).toHaveBeenLastCalledWith({ q: "ana", limit: 1 });
  });

  it("detalle con historial; sin id válido no consulta", async () => {
    const directory: PatientDirectory = {
      page: vi.fn(),
      byId: vi.fn(async (id) =>
        id === ID
          ? {
              id,
              alias: "Ana",
              phone: "5512345678",
              consent: true,
              reminders: true,
            }
          : null,
      ),
      idsByPhone: vi.fn(async () => new Map()),
      history: vi.fn(async () => ({
        charges: [
          charge({ status: "verified", verifiedAt: "2026-12-14T11:00:00Z" }),
          charge({
            id: "1111111111111111",
            verifiedAt: "2026-12-14T11:00:00Z",
          }),
        ],
        verifiedPayments: 1,
        missed: 2,
      })),
    };
    expect(await appPatientDetail(directory, "5512345678")).toBeNull();
    expect(directory.byId).not.toHaveBeenCalled();
    const detail = await appPatientDetail(directory, ID);
    expect(detail?.stats).toEqual({ verifiedPayments: 1, missed: 2 });
    expect(detail?.charges[0]).toMatchObject({
      patient: { id: ID, alias: "Ana", phoneLast4: "5678" },
      verifiedAt: "2026-12-14T11:00:00Z",
    });
    // verifiedAt solo con el cobro conciliado.
    expect(detail?.charges[1]).not.toHaveProperty("verifiedAt");
    expect(JSON.stringify(detail?.charges)).not.toContain("5512345678");
  });

  it("toAppCharge no expone el teléfono completo", () => {
    expect(JSON.stringify(toAppCharge(charge(), ID))).not.toContain("55123");
  });
});

describe("pagos verificados v1", () => {
  const rows = [
    {
      chargeId: "aaaaaaaaaaaaaaaa",
      alias: "Ana",
      amountMinor: 1000,
      concept: "Consulta",
      verifiedAt: "2026-12-14T17:00:00.000Z",
      evidence: { sha256: "f".repeat(64), checkedAt: "2026-12-14T17:05:00Z" },
    },
    {
      chargeId: "bbbbbbbbbbbbbbbb",
      alias: "Luis",
      amountMinor: 2000,
      concept: "Consulta",
      verifiedAt: "2026-12-14T16:00:00.000Z",
    },
  ];

  it("convierte días de México a instantes y pagina por cursor", async () => {
    const verified = vi.fn<PaymentHistory["verified"]>(async () => rows);
    const result = await listVerifiedPayments(
      { verified },
      { from: "2026-12-14", to: "2026-12-14", cursor: null, limit: 1 },
    );
    expect(verified).toHaveBeenCalledWith({
      from: "2026-12-14T06:00:00.000Z",
      to: "2026-12-15T06:00:00.000Z",
      limit: 2,
    });
    if (result === "invalid") throw new Error("invalid");
    expect(result.items).toEqual([rows[0]]);
    expect(result.nextCursor).toBe(paymentCursor(rows[0] as never));
    expect(readPaymentCursor(result.nextCursor as string)).toEqual({
      verifiedAt: "2026-12-14T17:00:00.000Z",
      chargeId: "aaaaaaaaaaaaaaaa",
    });
  });

  it("rechaza fechas, rangos y cursores inválidos", async () => {
    const verified = vi.fn<PaymentHistory["verified"]>(async () => []);
    for (const o of [
      { from: "2026-02-31", to: null, cursor: null },
      { from: "14/12/2026", to: null, cursor: null },
      { from: "2026-12-15", to: "2026-12-14", cursor: null },
      { from: null, to: null, cursor: "no es cursor!" },
      {
        from: null,
        to: null,
        cursor: Buffer.from('["x","y"]').toString("base64url"),
      },
    ])
      expect(await listVerifiedPayments({ verified }, { ...o, limit: 5 })).toBe(
        "invalid",
      );
    expect(verified).not.toHaveBeenCalled();
  });
});

describe("perfil v1", () => {
  const profile: AccountProfile = {
    name: "Ana",
    clinic: "Nutri Ana",
    priceMinor: 65_000,
    depositMinor: 20_000,
    clabe: "002010077777777771",
    holder: "Ana López",
  };
  const account: Account = {
    operatorId: "op-1",
    phone: "5215512345678",
    status: "activa",
    businessId: "c00000000000000000001",
    profile,
    channel: "en-corto",
    bank: { status: "activa", peyId: "pey-1" },
    createdAt: now.toISOString(),
  };
  const caller = {
    operatorId: "op-1",
    businessId: "c00000000000000000001",
    phone: "5215512345678",
  };

  it("enmascara la CLABE y omite perfil para operadoras fijas", () => {
    expect(maskClabe(profile.clabe)).toBe("•••• 7771");
    const me = appMe(caller, account);
    expect(me).toMatchObject({
      phone: "5512345678",
      profile: { clabeMasked: "•••• 7771" },
      bank: { status: "activa" },
      channel: "en-corto",
    });
    expect(JSON.stringify(me)).not.toContain(profile.clabe);
    expect(appMe(caller, null)).toEqual({
      operatorId: "op-1",
      businessId: "c00000000000000000001",
      phone: "5512345678",
      channel: "en-corto",
      clientChannel: "window",
      // D30: aviso de citas sin confirmar apagado (sin cuenta propia).
      unconfirmedAlertHours: 0,
      canCharge: true,
    });
    // D26: con plantilla de invitación configurada.
    expect(appMe(caller, null, "template").clientChannel).toBe("template");
  });

  it("canCharge: con CLABE propia obligatoria, solo si ya está activa", () => {
    const required = { requireOwnAccount: true };
    expect(appMe(caller, account).canCharge).toBe(true);
    expect(appMe(caller, account, "window", required).canCharge).toBe(true);
    for (const status of ["por-registrar", "pendiente", "rechazada"] as const)
      expect(
        appMe(caller, { ...account, bank: { status } }, "window", required)
          .canCharge,
      ).toBe(false);
    // Una operadora fija no tiene CLABE propia: tampoco cobra en este modo.
    expect(appMe(caller, null, "window", required).canCharge).toBe(false);
    expect(appMe(caller, null).canCharge).toBe(true);
  });

  it("valida como el alta (dígito verificador, anticipo, campos)", () => {
    expect(patchProfile(profile, {})).toBeTypeOf("string");
    expect(patchProfile(profile, { phone: "1" })).toBeTypeOf("string");
    expect(patchProfile(profile, { clabe: "002010077777777772" })).toBe(
      "Revisa tu CLABE.",
    );
    expect(patchProfile(profile, { depositMinor: 70_000 })).toBeTypeOf(
      "string",
    );
    expect(patchProfile(profile, { priceMinor: 99 })).toBeTypeOf("string");
    expect(patchProfile(profile, { priceMinor: 650.5 })).toBeTypeOf("string");
    expect(patchProfile(profile, { name: "A" })).toBeTypeOf("string");
    expect(
      patchProfile({ ...profile, specialty: "Nutrición" }, { specialty: null }),
    ).not.toHaveProperty("specialty");
    expect(patchProfile(profile, { priceMinor: 80_000 })).toMatchObject({
      priceMinor: 80_000,
    });
  });

  it("cambiar CLABE o titular reinicia el registro en pey", async () => {
    const updateProfile = vi.fn<AppProfileStore["updateProfile"]>(
      async (_id, _expected, next, resetBank): Promise<Account> => ({
        ...account,
        profile: next,
        bank: resetBank ? { status: "por-registrar" } : { status: "activa" },
      }),
    );
    const store: AppProfileStore = {
      get: async () => account,
      clabeInUse: async () => false,
      updateProfile,
    };
    await updateAppProfile(store, "op-1", { priceMinor: 70_000 }, now);
    expect(updateProfile.mock.calls[0]?.[3]).toBe(false);
    const changed = await updateAppProfile(
      store,
      "op-1",
      { clabe: "012180015555555550" },
      now,
    );
    expect(updateProfile.mock.calls[1]?.[1]).toEqual({
      clabe: profile.clabe,
      holder: profile.holder,
    });
    expect(updateProfile.mock.calls[1]?.[3]).toBe(true);
    expect(changed).toMatchObject({
      account: { bank: { status: "por-registrar" } },
    });
    await updateAppProfile(store, "op-1", { holder: "Ana María López" }, now);
    expect(updateProfile.mock.calls[2]?.[3]).toBe(true);
  });

  it("sin perfil o con cambio concurrente no escribe", async () => {
    const updateProfile = vi.fn(async () => null);
    expect(
      await updateAppProfile(
        { get: async () => null, clabeInUse: async () => false, updateProfile },
        "op-1",
        { name: "Ana" },
        now,
      ),
    ).toBe("no_profile");
    expect(updateProfile).not.toHaveBeenCalled();
    expect(
      await updateAppProfile(
        {
          get: async () => account,
          clabeInUse: async () => false,
          updateProfile,
        },
        "op-1",
        { name: "Ana B" },
        now,
      ),
    ).toBe("conflict");
  });
});
