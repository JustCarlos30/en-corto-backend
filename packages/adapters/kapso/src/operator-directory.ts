import { createHash } from "node:crypto";

/** Allowlist de operadores: id opaco por negocio/número → teléfono sin "+". */
export function operatorDirectory(
  businessId: string,
  phoneNumberId: string,
  phones: readonly string[],
): Map<string, string> {
  if (
    !businessId.trim() ||
    !/^\d+$/.test(phoneNumberId) ||
    phones.length > 16
  ) {
    throw new Error("Invalid business access configuration");
  }
  const directory = new Map<string, string>();
  for (const value of phones) {
    if (!/^\+?\d{7,15}$/.test(value)) {
      throw new Error("Invalid business access configuration");
    }
    const phone = value.replace(/^\+/, "");
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          "kapso.business.operator.v1",
          businessId,
          phoneNumberId,
          phone,
        ]),
      )
      .digest("hex");
    directory.set(id, phone);
  }
  return directory;
}
