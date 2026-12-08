import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open } from "node:fs/promises";
import {
  operatorDirectory,
  sendKapsoLoginLink,
  sendKapsoText,
} from "@yacayo/adapter-kapso";
import { type BusinessAuthStore, LOGIN_LINK_MS } from "@yacayo/application";

const PREVIEW_DIRECTORY = "/tmp/yacayo-business-preview";
const processingStores = new WeakSet<BusinessAuthStore>();
const processingOperators = new Set<string>();

async function writePreview(
  operatorId: string,
  extension: "link" | "reply",
  content: string,
): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(operatorId)) throw new Error();
  try {
    await mkdir(PREVIEW_DIRECTORY, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const directory = await lstat(PREVIEW_DIRECTORY);
  if (!directory.isDirectory() || directory.uid !== process.getuid?.()) {
    throw new Error();
  }
  await chmod(PREVIEW_DIRECTORY, 0o700);
  const file = await open(
    `${PREVIEW_DIRECTORY}/${operatorId}.${extension}`,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_NOFOLLOW |
      constants.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== directory.uid)
      throw new Error();
    await file.chmod(0o600);
    await file.truncate(0);
    await file.writeFile(content, "utf8");
  } finally {
    await file.close();
  }
}

export function createOperatorReply(options: {
  businessId: string;
  phoneNumberId: string;
  phones: readonly string[];
  mode: "preview" | "live";
  apiKey?: string;
}): (operatorId: string, commandId: string, text: string) => Promise<void> {
  const directory = operatorDirectory(
    options.businessId,
    options.phoneNumberId,
    options.phones,
  );
  const { mode, apiKey, phoneNumberId } = options;
  if (
    (mode !== "preview" && mode !== "live") ||
    (mode === "live" && !apiKey?.trim())
  ) {
    throw new Error("Business reply configuration failed");
  }
  return async (operatorId, commandId, text) => {
    try {
      const phone = directory.get(operatorId);
      if (!phone) throw new Error();
      if (mode === "preview") {
        await writePreview(
          operatorId,
          "reply",
          JSON.stringify({ id: commandId, text }),
        );
      } else {
        await sendKapsoText(apiKey ?? "", phoneNumberId, phone, text);
      }
    } catch {
      throw new Error("Business reply delivery failed");
    }
  };
}

export async function processNextBusinessLogin(
  store: BusinessAuthStore,
  options: {
    businessId: string;
    phoneNumberId: string;
    phones: readonly string[];
    origin: string;
    mode: "preview" | "live";
    apiKey?: string;
  },
): Promise<boolean> {
  if (processingStores.has(store)) return false;
  processingStores.add(store);
  let lockedOperator: string | undefined;
  try {
    const { businessId, phoneNumberId, origin, mode, apiKey } = options;
    const directory = operatorDirectory(
      businessId,
      phoneNumberId,
      options.phones,
    );
    const parsedOrigin = new URL(origin);
    if (
      parsedOrigin.origin !== origin ||
      !["https:", "http:"].includes(parsedOrigin.protocol) ||
      (mode !== "preview" && mode !== "live") ||
      (mode === "live" && !apiKey?.trim())
    ) {
      throw new Error();
    }
    const request = await store.claimLogin(new Date());
    if (!request) return false;
    const phone = directory.get(request.operatorId);
    // Revoked identities and overlapping requests are consumed without delivery.
    if (!phone || processingOperators.has(request.operatorId)) return true;
    lockedOperator = request.operatorId;
    processingOperators.add(lockedOperator);
    const token = randomBytes(32).toString("base64url");
    const linkHash = createHash("sha256").update(token).digest("hex");
    const now = new Date();
    if (
      !(await store.issueLink(
        request.requestId,
        linkHash,
        now,
        new Date(now.getTime() + LOGIN_LINK_MS),
      ))
    ) {
      return true;
    }
    // Persist the one-shot issuance before attempting delivery. Never retry an uncertain send.
    const url = `${origin}/acceso#${token}`;
    if (mode === "preview") await writePreview(request.operatorId, "link", url);
    else await sendKapsoLoginLink(apiKey ?? "", phoneNumberId, phone, url);
    return true;
  } catch {
    throw new Error("Business login processing failed");
  } finally {
    if (lockedOperator) processingOperators.delete(lockedOperator);
    processingStores.delete(store);
  }
}
