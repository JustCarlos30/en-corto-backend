import { readFile, stat } from "node:fs/promises";
import { createCepVerifier } from "../packages/adapters/cep/dist/index.js";

// Herramienta privada de integración: no expone un portal ni acredita pagos.
const [flag, xmlPath, expectedPath, ...extra] = process.argv.slice(2);
if (flag !== "--live" || !xmlPath || !expectedPath || extra.length) {
  console.error(
    "Uso: node scripts/verify-cep.mjs --live CEP.xml esperado.json (envía XML a Banxico)",
  );
  process.exitCode = 2;
} else {
  try {
    if (
      (await stat(xmlPath)).size > 1024 * 1024 ||
      (await stat(expectedPath)).size > 8192
    )
      throw new Error("size");
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(
      await readFile(xmlPath),
    );
    const expected = JSON.parse(await readFile(expectedPath, "utf8"));
    const result = await createCepVerifier()(xml, expected);
    console.log(JSON.stringify(result));
    process.exitCode =
      result.status === "verified_evidence"
        ? 0
        : result.status === "unavailable"
          ? 3
          : 1;
  } catch {
    console.error(
      "No se pudo validar: revisa los archivos y los datos esperados. No se acredita ningún pago.",
    );
    process.exitCode = 2;
  }
}
