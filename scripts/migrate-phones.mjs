#!/usr/bin/env node
// Migración única de teléfonos antes de encender API_V1 (docs/api/DECISIONS.md, D12).
//
// Con API_V1=on, el operatorId se calcula sobre `52` + 10 dígitos. Las
// operadoras de México que entraron antes con la forma `521` + 10 dígitos
// tienen un operatorId distinto (sha256 de `521…`), y todo lo que cuelga de él
// (cuenta, sesiones, solicitudes, identidades web, pacientes, cobros, planes,
// memoria, conversaciones, dispositivos…) dejaría de coincidir.
//
// Qué hace:
//   1. Junta los teléfonos `521…` conocidos: `BUSINESS_OPERATOR_PHONES` y
//      `accounts.phone`. Para cada uno calcula el id viejo (sobre `521…`) y el
//      nuevo (sobre `52…`), igual que `operatorDirectory` de adapter-kapso.
//   2. Recorre todas las colecciones de la base y busca el id viejo en
//      cualquier campo (incluido `_id` y llaves compuestas como
//      `live:<id>` o `["negocio","live","chat:<id>"]`).
//   3. En dry-run (por omisión) solo informa. Con `--apply` reemplaza el id
//      viejo por el nuevo; si cambia `_id` inserta el documento nuevo y borra
//      el viejo dentro de una transacción por documento.
//
// Los teléfonos de pacientes, cobros y códigos ya se guardan a 10 dígitos y no
// cambian; `accounts.phone` se conserva tal cual (es el número al que se le
// escribe por WhatsApp, D12) y solo se reporta.
//
// Uso: ver `node scripts/migrate-phones.mjs --help`.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const HELP = `Migrar teléfonos 521… → 52… antes de encender API_V1.

Uso:
  MONGO_URI=... BUSINESS_ID=... KAPSO_PHONE_NUMBER_ID=... \\
  BUSINESS_OPERATOR_PHONES=... node scripts/migrate-phones.mjs [opciones]

Opciones:
  --apply                 Escribe los cambios (sin esto es dry-run).
  --db <nombre>           Base de datos (o MONGO_DB); por omisión la del URI.
  --report <ruta>         Archivo JSON del reporte
                          (por omisión migrate-phones-<fecha>.json).
  --merge-strategy report Única estrategia: reporta y salta colisiones.
  --help                  Esta ayuda.

Variables: MONGO_URI (obligatoria), MONGO_DB, BUSINESS_ID,
KAPSO_PHONE_NUMBER_ID (obligatorias, las mismas del api), BUSINESS_OPERATOR_PHONES.
Con --apply Mongo debe ser un replica set (transacciones).`;

const LEGACY = /^521(\d{10})$/;
const HEX64 = /[0-9a-f]{64}/g;
const PHONE_LIKE = /\+?\d{10,15}/g;

/** Mismo id que `operatorDirectory` (adapter-kapso) para un número sin «+». */
export function operatorIdFor(businessId, phoneNumberId, phone) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "kapso.business.operator.v1",
        businessId,
        phoneNumberId,
        phone,
      ]),
    )
    .digest("hex");
}

/** Solo los últimos 4 dígitos. */
export const maskPhone = (phone) => `***${String(phone).slice(-4)}`;
const maskId = (id) => `${id.slice(0, 8)}…`;
/** Enmascara ids de operadora y cualquier secuencia que parezca teléfono. */
export const maskText = (text) =>
  String(text)
    .replace(HEX64, (h) => maskId(h))
    .replace(PHONE_LIKE, (p) => maskPhone(p));
const showId = (id) =>
  maskText(typeof id === "string" ? id : (JSON.stringify(id) ?? String(id)));

const isPlain = (v) =>
  v !== null &&
  typeof v === "object" &&
  !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype ||
    Object.getPrototypeOf(v) === null);

/** Recorre strings y llaves de objetos/arreglos simples (no BSON: Date, Binary…). */
function walk(value, path, visit) {
  if (typeof value === "string") {
    visit(value, path, "value");
  } else if (Array.isArray(value)) {
    for (const item of value) walk(item, `${path}[]`, visit);
  } else if (isPlain(value)) {
    for (const [k, v] of Object.entries(value)) {
      const child = path ? `${path}.${k}` : k;
      visit(k, child, "key");
      walk(v, child, visit);
    }
  }
}

/** Copia con cada id viejo reemplazado (en valores y llaves). */
function replaceIds(value, swap) {
  if (typeof value === "string") return swap(value);
  if (Array.isArray(value)) return value.map((v) => replaceIds(v, swap));
  if (isPlain(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value))
      out[swap(k)] = replaceIds(v, swap);
    return out;
  }
  return value;
}

const sameValue = (a, b) => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return a === b;
  }
};

/** Normaliza BUSINESS_OPERATOR_PHONES sin modificar el entorno. */
export function normalizeOperatorPhones(raw) {
  const entries = String(raw ?? "")
    .split(",")
    .map((n) => n.trim().replace(/^\+/, ""))
    .filter(Boolean);
  const normalized = entries.map((n) => n.replace(/^521(\d{10})$/, "52$1"));
  const legacy = entries.filter((n) => LEGACY.test(n)).length;
  const duplicates = normalized.length - new Set(normalized).size;
  return { entries, normalized, legacy, duplicates };
}

/** true si la conexión es a un replica set o mongos (hay transacciones). */
async function supportsTransactions(db) {
  const hello = await db.admin().command({ hello: 1 });
  return Boolean(hello.setName) || hello.msg === "isdbgrid";
}

/**
 * Corre la migración sobre `db`. Devuelve el reporte (sin teléfonos completos).
 * `apply: false` no escribe nada.
 */
export async function migratePhones({
  client,
  db,
  businessId,
  phoneNumberId,
  operatorPhones = "",
  apply = false,
  mergeStrategy = "report",
  log = () => {},
}) {
  if (mergeStrategy !== "report")
    throw new Error(
      `--merge-strategy ${mergeStrategy} no está implementada; solo "report" (resolver a mano, ver docs/api/DECISIONS.md).`,
    );
  if (!businessId || !phoneNumberId || !/^\d+$/.test(phoneNumberId))
    throw new Error(
      "Faltan BUSINESS_ID y KAPSO_PHONE_NUMBER_ID (los mismos del api): sin ellos no se puede calcular el operatorId.",
    );
  const transactions = await supportsTransactions(db);
  if (apply && !transactions)
    throw new Error(
      "Mongo no es un replica set: --apply necesita transacciones para cambiar _id. Conéctate al replica set (p. ej. ?replicaSet=rs0) y vuelve a correr.",
    );

  const report = {
    startedAt: new Date().toISOString(),
    mode: apply ? "apply" : "dry-run",
    database: db.databaseName,
    mergeStrategy,
    replicaSet: transactions,
    env: {},
    phones: [],
    collections: {},
    collisions: [],
    warnings: [],
    totals: { documents: 0, changed: 0, skipped: 0, errors: 0 },
  };

  // 1. Teléfonos 521… conocidos → id viejo y nuevo.
  const env = normalizeOperatorPhones(operatorPhones);
  report.env.BUSINESS_OPERATOR_PHONES = {
    entries: env.entries.length,
    legacy: env.legacy,
    duplicatesAfterNormalizing: env.duplicates,
    normalizedMasked: env.normalized
      .map((n) =>
        n.length === 12 && n.startsWith("52")
          ? `52${maskPhone(n)}`
          : maskPhone(n),
      )
      .join(","),
  };
  if (env.duplicates > 0)
    report.warnings.push(
      "BUSINESS_OPERATOR_PHONES tiene el mismo número en forma 52 y 521: deja uno solo (la config rechaza duplicados).",
    );

  const byOld = new Map();
  const addPhone = (phone, source) => {
    const m = LEGACY.exec(phone);
    if (!m) return;
    const oldId = operatorIdFor(businessId, phoneNumberId, phone);
    const entry = byOld.get(oldId) ?? {
      phone,
      oldId,
      newId: operatorIdFor(businessId, phoneNumberId, `52${m[1]}`),
      sources: new Set(),
    };
    entry.sources.add(source);
    byOld.set(oldId, entry);
  };
  for (const phone of env.entries) addPhone(phone, "BUSINESS_OPERATOR_PHONES");

  const accounts = db.collection("accounts");
  const legacyAccounts = await accounts
    .find(
      { phone: { $regex: "^521\\d{10}$" } },
      { projection: { _id: 1, phone: 1 } },
    )
    .toArray();
  let mismatched = 0;
  for (const account of legacyAccounts) {
    const oldId = operatorIdFor(businessId, phoneNumberId, account.phone);
    const newId = operatorIdFor(
      businessId,
      phoneNumberId,
      account.phone.replace(LEGACY, "52$1"),
    );
    if (account._id !== oldId && account._id !== newId) mismatched++;
    addPhone(account.phone, "accounts");
  }
  if (mismatched > 0) {
    report.warnings.push(
      `${mismatched} cuenta(s) con teléfono 521… cuyo _id no coincide con BUSINESS_ID/KAPSO_PHONE_NUMBER_ID: revisa que sean los del api.`,
    );
    if (apply)
      throw new Error(
        `${mismatched} cuenta(s) no coinciden con BUSINESS_ID/KAPSO_PHONE_NUMBER_ID; no se escribe nada. Corre el dry-run y revisa las variables.`,
      );
  }

  const byNew = new Map([...byOld.values()].map((e) => [e.newId, e]));

  // 2. Recorre todas las colecciones: dónde aparece cada id viejo o nuevo.
  const names = (await db.listCollections({}, { nameOnly: true }).toArray())
    .filter((c) => (c.type ?? "collection") === "collection")
    .map((c) => c.name)
    .filter((n) => !n.startsWith("system."))
    .sort();
  const found = []; // { collection, doc, olds:Set, fields:Set }
  const seenOld = new Map(); // oldId → [{collection,_id}]
  const seenNew = new Set();
  for (const name of names) {
    const stats = {
      scanned: 0,
      matched: 0,
      [apply ? "changed" : "wouldChange"]: 0,
      idChanges: 0,
      skippedCollision: 0,
      errors: 0,
      fields: {},
      legacyPhoneFields: {},
    };
    if (byOld.size === 0) {
      stats.scanned = await db.collection(name).estimatedDocumentCount();
      report.collections[name] = stats;
      continue;
    }
    for await (const doc of db.collection(name).find({})) {
      stats.scanned++;
      const olds = new Set();
      const fields = new Set();
      walk(doc, "", (text, path, kind) => {
        if (kind === "value" && LEGACY.test(text))
          stats.legacyPhoneFields[path] =
            (stats.legacyPhoneFields[path] ?? 0) + 1;
        for (const hex of text.match(HEX64) ?? []) {
          if (byOld.has(hex)) {
            olds.add(hex);
            fields.add(kind === "key" ? `${path} (llave)` : path);
          } else if (byNew.has(hex)) seenNew.add(hex);
        }
      });
      if (olds.size === 0) continue;
      stats.matched++;
      for (const old of olds) {
        const list = seenOld.get(old) ?? [];
        list.push({ collection: name, _id: showId(doc._id) });
        seenOld.set(old, list);
      }
      found.push({ collection: name, doc, olds, fields });
    }
    report.collections[name] = stats;
  }

  // 3. Colisión: el mismo teléfono ya tiene datos con el id nuevo.
  const collided = new Set();
  for (const entry of byOld.values()) {
    const status = !seenOld.has(entry.oldId)
      ? seenNew.has(entry.newId)
        ? "migrado"
        : "sin-datos"
      : seenNew.has(entry.newId)
        ? "colision"
        : "por-migrar";
    if (status === "colision") {
      collided.add(entry.oldId);
      report.collisions.push({
        phone: maskPhone(entry.phone),
        oldId: maskId(entry.oldId),
        newId: maskId(entry.newId),
        legacyDocuments: seenOld.get(entry.oldId),
      });
    }
    report.phones.push({
      phone: maskPhone(entry.phone),
      sources: [...entry.sources],
      oldId: maskId(entry.oldId),
      newId: maskId(entry.newId),
      status,
      documents: seenOld.get(entry.oldId)?.length ?? 0,
    });
  }

  // 4. Cambios por documento.
  const swap = (text) =>
    text.replace(HEX64, (hex) => {
      const entry = byOld.get(hex);
      return entry && !collided.has(hex) ? entry.newId : hex;
    });
  const changedKey = apply ? "changed" : "wouldChange";
  for (const { collection, doc, olds, fields } of found) {
    const stats = report.collections[collection];
    report.totals.documents++;
    if ([...olds].some((o) => collided.has(o))) {
      stats.skippedCollision++;
      report.totals.skipped++;
      continue;
    }
    for (const f of fields) stats.fields[f] = (stats.fields[f] ?? 0) + 1;
    const next = replaceIds(doc, swap);
    const idChanged = !sameValue(next._id, doc._id);
    if (!apply) {
      stats[changedKey]++;
      if (idChanged) stats.idChanges++;
      report.totals.changed++;
      continue;
    }
    const col = db.collection(collection);
    try {
      if (idChanged) {
        const session = client.startSession();
        try {
          await session.withTransaction(async () => {
            await col.insertOne(next, { session });
            const gone = await col.deleteOne({ _id: doc._id }, { session });
            if (gone.deletedCount !== 1)
              throw new Error("el documento viejo ya no existe");
          });
        } finally {
          await session.endSession();
        }
        stats.idChanges++;
      } else {
        const set = {};
        const unset = {};
        for (const key of new Set([
          ...Object.keys(doc),
          ...Object.keys(next),
        ])) {
          if (key === "_id") continue;
          if (!(key in next)) unset[key] = "";
          else if (!sameValue(doc[key], next[key])) set[key] = next[key];
        }
        await col.updateOne(
          { _id: doc._id },
          {
            ...(Object.keys(set).length ? { $set: set } : {}),
            ...(Object.keys(unset).length ? { $unset: unset } : {}),
          },
          { writeConcern: { w: "majority" } },
        );
      }
      stats[changedKey]++;
      report.totals.changed++;
    } catch (error) {
      stats.errors++;
      report.totals.errors++;
      const duplicate = error?.code === 11000;
      report.warnings.push(
        `${collection} ${showId(doc._id)}: ${duplicate ? "ya existe un documento con el id nuevo (colisión); se dejó el viejo" : maskText(error?.message ?? error)}`,
      );
    }
  }

  // Quita colecciones sin nada que contar del detalle, pero conserva el conteo.
  for (const [name, stats] of Object.entries(report.collections)) {
    const { fields, legacyPhoneFields, ...rest } = stats;
    report.collections[name] = {
      ...rest,
      ...(Object.keys(fields).length ? { fields } : {}),
      ...(Object.keys(legacyPhoneFields).length ? { legacyPhoneFields } : {}),
    };
  }
  report.finishedAt = new Date().toISOString();
  log(summary(report));
  return report;
}

/** Resumen legible para la terminal (enmascarado). */
export function summary(report) {
  const lines = [
    `Migración de teléfonos (${report.mode}) en «${report.database}»; replica set: ${report.replicaSet ? "sí" : "no"}`,
    "",
    "Teléfonos 521… encontrados:",
  ];
  if (report.phones.length === 0) lines.push("  (ninguno)");
  for (const p of report.phones)
    lines.push(
      `  ${p.phone}  ${p.oldId} → ${p.newId}  ${p.status}  docs: ${p.documents}  (${p.sources.join(", ")})`,
    );
  lines.push("", "Por colección:");
  const key = report.mode === "apply" ? "changed" : "wouldChange";
  for (const [name, s] of Object.entries(report.collections)) {
    if (!s.matched && !s.legacyPhoneFields) continue;
    lines.push(
      `  ${name}: revisados ${s.scanned}, con id viejo ${s.matched}, ${report.mode === "apply" ? "cambiados" : "cambiarían"} ${s[key]} (cambio de _id: ${s.idChanges}), saltados por colisión ${s.skippedCollision}, errores ${s.errors}`,
    );
    if (s.fields) lines.push(`    campos: ${Object.keys(s.fields).join(", ")}`);
    if (s.legacyPhoneFields)
      lines.push(
        `    teléfonos 521… guardados (no se modifican): ${Object.entries(
          s.legacyPhoneFields,
        )
          .map(([f, n]) => `${f}×${n}`)
          .join(", ")}`,
      );
  }
  if (report.collisions.length) {
    lines.push("", "Colisiones (se saltaron; resolver a mano):");
    for (const c of report.collisions)
      lines.push(
        `  ${c.phone}: ${c.legacyDocuments.length} doc(s) con ${c.oldId} y ya hay datos con ${c.newId}`,
      );
  }
  const envInfo = report.env.BUSINESS_OPERATOR_PHONES;
  if (envInfo?.entries) {
    lines.push(
      "",
      `BUSINESS_OPERATOR_PHONES: ${envInfo.legacy} de ${envInfo.entries} en forma 521.`,
      `  Valor a poner (52 + 10 dígitos, sin «+», separados por coma): ${envInfo.normalizedMasked}`,
      "  Para cada número 521XXXXXXXXXX quita el 1 que sigue al 52. El script no cambia variables.",
    );
  }
  if (report.warnings.length) {
    lines.push("", "Avisos:");
    for (const w of report.warnings) lines.push(`  - ${w}`);
  }
  const t = report.totals;
  lines.push(
    "",
    `Total: ${t.documents} doc(s) con id viejo, ${report.mode === "apply" ? "cambiados" : "cambiarían"} ${t.changed}, saltados ${t.skipped}, errores ${t.errors}.`,
  );
  if (report.mode !== "apply")
    lines.push("Dry-run: no se escribió nada. Para aplicar: --apply.");
  return lines.join("\n");
}

function parseArgs(argv) {
  const args = { apply: false, mergeStrategy: "report" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`Falta el valor de ${a}`);
      return v;
    };
    if (a === "--apply") args.apply = true;
    else if (a === "--dry-run") args.apply = false;
    else if (a === "--db") args.db = value();
    else if (a === "--report") args.report = value();
    else if (a === "--merge-strategy") args.mergeStrategy = value();
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`Opción desconocida: ${a}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("Falta MONGO_URI");
  // El driver que ya usa el adaptador de Mongo del workspace.
  const require = createRequire(
    new URL("../packages/adapters/mongo/package.json", import.meta.url),
  );
  const { MongoClient } = require("mongodb");
  const client = await MongoClient.connect(uri, {
    serverSelectionTimeoutMS: 10_000,
  });
  try {
    const db = client.db(args.db ?? process.env.MONGO_DB ?? undefined);
    const report = await migratePhones({
      client,
      db,
      businessId: process.env.BUSINESS_ID,
      phoneNumberId: process.env.KAPSO_PHONE_NUMBER_ID,
      operatorPhones: process.env.BUSINESS_OPERATOR_PHONES ?? "",
      apply: args.apply,
      mergeStrategy: args.mergeStrategy,
      log: (text) => console.log(text),
    });
    const file =
      args.report ??
      `migrate-phones-${report.startedAt.replace(/[:.]/g, "-")}.json`;
    writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, {
      mode: 0o600,
    });
    console.log(`\nReporte: ${file}`);
    if (report.totals.errors > 0) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`Error: ${maskText(error?.message ?? error)}`);
    process.exitCode = 1;
  });
}
