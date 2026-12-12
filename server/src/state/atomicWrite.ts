import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  const delays = [15, 30, 60];
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code && TRANSIENT_RENAME_ERRORS.has(code) && attempt < delays.length) {
        await sleep(delays[attempt]);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Atomically writes text or binary data to targetPath via a temporary sibling
 * file followed by rename, cleaning up the temporary file on any failure.
 */
export async function atomicWriteFile(
  targetPath: string,
  data: string | Buffer,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });

  const suffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const tempPath = `${targetPath}.${suffix}`;

  try {
    if (typeof data === 'string') {
      await fs.writeFile(tempPath, data, 'utf8');
    } else {
      await fs.writeFile(tempPath, data);
    }
    await renameWithRetry(tempPath, targetPath);
  } catch (err) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw err;
  }
}
