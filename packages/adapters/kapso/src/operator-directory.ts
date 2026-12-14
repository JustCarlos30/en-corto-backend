import { createHash } from "node:crypto";
import { canonicalWhatsAppPhone } from "@encorto/application";

/**
 * Allowlist de operadores: id opaco por negocio/número → teléfono sin "+".
 * Con `canonical` (API_V1=on), el id se calcula sobre la forma canónica del
 * número (`52…`/`521…` → `52` + 10 dígitos) para que un mismo teléfono tenga
 * un solo operatorId; el valor sigue siendo el número tal cual (para
 * responderle y para comparar con el remitente de Kapso).
 */
export function operatorDirectory(
  businessId: string,
  phoneNumberId: string,
  phones: readonly string[],
  options: { canonical?: boolean } = {},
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
          options.canonical ? canonicalWhatsAppPhone(phone) : phone,
        ]),
      )
      .digest("hex");
    directory.set(id, phone);
  }
  return directory;
}
