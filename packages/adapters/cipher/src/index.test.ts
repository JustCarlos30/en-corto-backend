import { describe, expect, it } from "vitest";
import {
  createSealedBoxCipher,
  generateSealedBoxKeys,
  keyId,
} from "./index.js";

const aad = JSON.stringify(["encorto.oauth.v1", "biz-a", "live", "google"]);

describe("sealed box", () => {
  it("only the private key holder opens, and only with the same AAD", async () => {
    const keys = generateSealedBoxKeys();
    const api = createSealedBoxCipher({ publicKey: keys.publicKey });
    const worker = createSealedBoxCipher(keys);
    const sealed = await api.seal("1//refresh-token", aad);
    expect(sealed.key).toBe(keyId(keys.publicKey));
    expect(sealed.ciphertext).not.toContain("refresh");
    expect(await worker.open(sealed, aad)).toBe("1//refresh-token");
    // La API no puede descifrar ni lo que ella misma cifró.
    await expect(api.open(sealed, aad)).rejects.toThrow();
    // Otra empresa (otro AAD) no descifra el mismo ciphertext.
    await expect(
      worker.open(sealed, aad.replace("biz-a", "biz-b")),
    ).rejects.toThrow();
  });

  it("each seal is unique and tampering is detected", async () => {
    const keys = generateSealedBoxKeys();
    const worker = createSealedBoxCipher(keys);
    const a = await worker.seal("token", aad);
    const b = await worker.seal("token", aad);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    const bytes = Buffer.from(a.ciphertext, "base64");
    bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1;
    await expect(
      worker.open({ ...a, ciphertext: bytes.toString("base64") }, aad),
    ).rejects.toThrow();
    await expect(
      worker.open({ ...a, ciphertext: "AAAA" }, aad),
    ).rejects.toThrow();
  });

  it("rejects mismatched pairs, foreign keys and other curves", async () => {
    const one = generateSealedBoxKeys();
    const two = generateSealedBoxKeys();
    expect(() =>
      createSealedBoxCipher({
        publicKey: one.publicKey,
        privateKey: two.privateKey,
      }),
    ).toThrow("Key pair mismatch");
    const sealed = await createSealedBoxCipher({
      publicKey: two.publicKey,
    }).seal("token", aad);
    await expect(createSealedBoxCipher(one).open(sealed, aad)).rejects.toThrow(
      "Unknown key",
    );
    expect(() =>
      createSealedBoxCipher({ publicKey: "bm90LWEta2V5" }),
    ).toThrow();
  });
});
