import { constants } from "node:fs";
import { chmod, lstat, mkdir, open } from "node:fs/promises";

const PREVIEW_DIRECTORY = "/tmp/yacayo-business-preview";

// Buzón local de preview: escribe enlaces/respuestas en archivos privados (0600, sin symlinks).
export async function writePreview(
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
