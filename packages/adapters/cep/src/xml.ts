import { createHash } from "node:crypto";
import { SaxesParser } from "saxes";

export const MAX_XML_BYTES = 1024 * 1024;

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

export interface ParsedCep {
  root: Record<string, string>;
  sender: Record<string, string>;
  beneficiary: Record<string, string>;
  amountMinor: number;
  sha256: string;
  cdaSha256: string;
}

export function validDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value
  );
}

function cents(value: string): number {
  if (!/^\d{1,13}(?:\.\d{1,2})?$/.test(value)) throw new Error("amount");
  const [whole, fraction = ""] = value.split(".");
  const amount = BigInt(whole ?? "") * 100n + BigInt(fraction.padEnd(2, "0"));
  if (amount <= 0 || amount > BigInt(Number.MAX_SAFE_INTEGER))
    throw new Error("amount");
  return Number(amount);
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

const fields: Record<string, string[]> = {
  SPEI_Tercero: [
    "FechaOperacion",
    "Hora",
    "ClaveSPEI",
    "claveRastreo",
    "sello",
    "numeroCertificado",
    "cadenaCDA",
  ],
  Ordenante: ["BancoEmisor", "Nombre", "TipoCuenta", "Cuenta", "RFC"],
  Beneficiario: [
    "BancoReceptor",
    "Nombre",
    "TipoCuenta",
    "Cuenta",
    "RFC",
    "Concepto",
    "IVA",
    "MontoPago",
  ],
};

/** Perfil acotado: SPEI tercero a tercero tipos 1/35/36, sin DTD, namespaces ni extensiones. */
export function parseCep(xml: string): ParsedCep {
  if (
    !xml ||
    Buffer.byteLength(xml) > MAX_XML_BYTES ||
    /<!DOCTYPE|<!ENTITY/i.test(xml)
  )
    throw new Error("xml");
  const nodes: Record<string, Record<string, string>> = {};
  let depth = 0;
  const parser = new SaxesParser({ xmlns: false });
  parser.on("error", () => {
    throw new Error("xml");
  });
  parser.on("xmldecl", (declaration) => {
    if (
      declaration.version !== "1.0" ||
      (declaration.encoding && !/^utf-8$/i.test(declaration.encoding))
    )
      throw new Error("encoding");
  });
  parser.on("doctype", () => {
    throw new Error("xml");
  });
  parser.on("processinginstruction", () => {
    throw new Error("xml");
  });
  parser.on("cdata", () => {
    throw new Error("xml");
  });
  parser.on("text", (text) => {
    if (text.trim()) throw new Error("xml");
  });
  parser.on("opentag", (tag) => {
    const allowed = fields[tag.name];
    if (
      !allowed ||
      nodes[tag.name] ||
      depth > 1 ||
      (depth === 0) !== (tag.name === "SPEI_Tercero")
    )
      throw new Error("xml");
    const attrs = tag.attributes;
    if (
      Object.keys(attrs).length !== allowed.length ||
      !allowed.every((key) => Object.hasOwn(attrs, key))
    )
      throw new Error("profile");
    // El validador refleja campos en HTML. No permitir markup o cierres de
    // atributos en los datos enviados, aunque estén escapados en el XML.
    if (Object.values(attrs).some((v) => /[<>&"'`\r\n]/.test(v)))
      throw new Error("profile");
    nodes[tag.name] = attrs;
    depth++;
  });
  parser.on("closetag", () => {
    depth--;
  });
  parser.write(xml).close();
  const root = nodes.SPEI_Tercero;
  const sender = nodes.Ordenante;
  const beneficiary = nodes.Beneficiario;
  if (!root || !sender || !beneficiary) throw new Error("profile");
  const chain = (root.cadenaCDA ?? "").split("|");
  const date = root.FechaOperacion ?? "";
  const dateParts = date.split("-");
  const signedFields = [
    dateParts
      .reverse()
      .join(""), // 3: fecha de operación
    chain[4], // fecha de abono: puede ser distinta de operación
    (root.Hora ?? "").replaceAll(":", ""),
    root.ClaveSPEI,
    sender.BancoEmisor,
    sender.Nombre,
    sender.TipoCuenta,
    sender.Cuenta,
    sender.RFC,
    beneficiary.BancoReceptor,
    beneficiary.Nombre,
    beneficiary.TipoCuenta,
    beneficiary.Cuenta,
    beneficiary.RFC,
    beneficiary.Concepto,
    beneficiary.IVA,
    beneficiary.MontoPago,
  ];
  if (
    chain.length !== 47 ||
    chain[0] !== "" ||
    chain[1] !== "" ||
    !["1", "35", "36"].includes(chain[2] ?? "") ||
    !validDate(date) ||
    !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(root.Hora ?? "") ||
    !/^\d{20}$/.test(root.numeroCertificado ?? "") ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(root.sello ?? "") ||
    chain.at(-1) !== root.sello ||
    chain.at(-2) !== "" ||
    chain.at(-3) !== root.numeroCertificado ||
    signedFields.some((field, i) => field !== chain[i + 3])
  )
    throw new Error("profile");
  return {
    root,
    sender,
    beneficiary,
    amountMinor: cents(beneficiary.MontoPago ?? ""),
    sha256: createHash("sha256").update(xml).digest("hex"),
    cdaSha256: createHash("sha256")
      .update(root.cadenaCDA ?? "")
      .digest("hex"),
  };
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
