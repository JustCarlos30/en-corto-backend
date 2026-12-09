import { open } from "node:fs/promises";
import { createCepVerifier } from "../packages/adapters/cep/dist/index.js";

// Herramienta privada de integración: no expone un portal ni acredita pagos.

/** Lee un archivo con tope de tamaño sobre el mismo descriptor (sin carrera). */
async function readLimited(path, limit) {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > limit) throw new Error("size");
    return await file.readFile();
  } finally {
    await file.close();
  }
}
const [flag, xmlPath, expectedPath, ...extra] = process.argv.slice(2);
if (flag !== "--live" || !xmlPath || !expectedPath || extra.length) {
  console.error(
    "Uso: node scripts/verify-cep.mjs --live CEP.xml esperado.json (envía XML a Banxico)",
  );
  process.exitCode = 2;
} else {
  try {
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(
      await readLimited(xmlPath, 1024 * 1024),
    );
    const expected = JSON.parse(
      (await readLimited(expectedPath, 8192)).toString("utf8"),
    );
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
