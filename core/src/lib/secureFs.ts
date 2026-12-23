import { chmod, mkdir, writeFile } from "node:fs/promises";

/** Directory mode for report and artifact folders: owner only. */
export const PRIVATE_DIR_MODE = 0o700;
/** File mode for reports and artifacts: owner read and write only. */
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Create `dir` (and missing parents) readable by the owner only. A directory
 * that already exists keeps its mode: it may be the caller's working directory.
 */
export async function mkdirPrivate(dir: string): Promise<void> {
  const created = await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  // `mode` is filtered by the umask; tighten what this call created.
  if (created) await chmod(dir, PRIVATE_DIR_MODE).catch(() => {});
}

/**
 * Write a file readable by the owner only. `mode` applies at creation and is
 * filtered by the umask, so the chmod also covers a file that already existed.
 */
export async function writePrivateFile(file: string, data: string | Uint8Array): Promise<void> {
  await writeFile(file, data, { mode: PRIVATE_FILE_MODE });
  await chmod(file, PRIVATE_FILE_MODE).catch(() => {});
}
