# @encorto/adapter-cipher

> Cifrado de refresh tokens OAuth con *sealed box*: X25519 + HKDF-SHA256 + AES-256-GCM, con AAD por empresa. Sin llamadas a AWS.

**Capa:** adaptador · **Depende de:** `@encorto/application` (puerto `TokenCipher`) · **Decisión:** [0015](https://github.com/JustCarlos30/en-corto/blob/main/docs/tecnico/asistente/0015-conexiones-oauth.md)

| Export | Qué hace |
| --- | --- |
| [`createSealedBoxCipher`](src/sealed-box.ts) | Con solo la llave pública (API) cifra; con el par completo (worker) también descifra. Rechaza pares que no coinciden y ciphertexts de otra llave. |
| [`generateSealedBoxKeys`](src/sealed-box.ts) | Genera un par nuevo en base64 DER (`pnpm oauth:keys`). |
| [`keyId`](src/sealed-box.ts) | Huella de la llave pública que se guarda con cada ciphertext, para rotar. |

Pruebas: [`src/index.test.ts`](src/index.test.ts).
