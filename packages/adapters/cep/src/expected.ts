import { type ParsedCep, validDate } from "./xml.js";

// Datos esperados del cobro y su comparación contra el CEP parseado.

/** Datos del cobro guardados por el servidor, nunca derivados de la captura. */
export interface ExpectedCep {
  operationDate: string;
  amountMinor: number;
  beneficiaryAccount: string;
  senderBank: string;
  receiverBank: string;
  receiverBankCode: string;
  trackingKey: string;
}

export function validateExpected(value: ExpectedCep): void {
  if (
    !value ||
    ![
      value.operationDate,
      value.beneficiaryAccount,
      value.senderBank,
      value.receiverBank,
      value.receiverBankCode,
      value.trackingKey,
    ].every((v) => typeof v === "string") ||
    !validDate(value.operationDate) ||
    !Number.isSafeInteger(value.amountMinor) ||
    value.amountMinor <= 0 ||
    !/^\d{18}$/.test(value.beneficiaryAccount) ||
    !/^\d{5}$/.test(value.receiverBankCode) ||
    !/^[A-Za-z0-9]{1,30}$/.test(value.trackingKey) ||
    ![value.senderBank, value.receiverBank].every(
      (bank) =>
        typeof bank === "string" && bank.length > 0 && bank.length <= 100,
    )
  ) {
    throw new Error("Invalid expected CEP data");
  }
}

export function matches(cep: ParsedCep, expected: ExpectedCep): boolean {
  return (
    cep.root.FechaOperacion === expected.operationDate &&
    cep.amountMinor === expected.amountMinor &&
    cep.beneficiary.Cuenta === expected.beneficiaryAccount &&
    cep.beneficiary.TipoCuenta === "40" &&
    cep.sender.BancoEmisor === expected.senderBank &&
    cep.beneficiary.BancoReceptor === expected.receiverBank &&
    cep.root.ClaveSPEI === expected.receiverBankCode &&
    cep.root.claveRastreo === expected.trackingKey
  );
}
