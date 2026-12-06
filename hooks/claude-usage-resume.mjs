import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export function transcriptCursor(path) {
  try {
    const { dev, ino, size } = statSync(path);
    return { dev, ino, size };
  } catch { return null; }
}

// Claude writes the user record after synchronous UserPromptSubmit hooks return. Only inspect
// records from this submission or since the correlated rate-limit failure in the same file.
export async function verifyUsageResume(payload, failureCursor) {
  let fd;
  try {
    fd = openSync(payload.transcript_path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const file = fstatSync(fd);
    if (!file.isFile()) return false;
    if (failureCursor && (failureCursor.dev !== file.dev || failureCursor.ino !== file.ino || file.size < failureCursor.size)) return false;
    const offset = Math.max(failureCursor?.size ?? file.size, file.size - 64 * 1024);
    const preceding = Buffer.alloc(1);
    const partial = offset > 0 && (readSync(fd, preceding, 0, 1, offset - 1) !== 1 || preceding[0] !== 10);
    const limit = 256 * 1024;
    process.stdout.write('{"async":true}\n');
    const deadline = Date.now() + 2000;
    let inspected = 0;
    do {
      const size = Math.min(fstatSync(fd).size - offset, limit);
      if (size < 0) return false;
      if (size > inspected) {
        const data = Buffer.alloc(size);
        const count = readSync(fd, data, 0, size, offset);
        const lines = data.toString('utf8', 0, count).split('\n');
        lines.pop(); // Claude may still be writing the final line.
        if (partial) lines.shift();
        for (const line of lines) {
          let record;
          try { record = JSON.parse(line); } catch { continue; }
          if (record?.type !== 'user' || record.sessionId !== payload.session_id || record.promptId !== payload.prompt_id || !record.origin) continue;
          return record.isSidechain === false && record.isMeta === true && record.origin.kind === 'auto-continuation';
        }
        inspected = count;
        if (count === limit) return false;
      }
      await delay(40);
    } while (Date.now() < deadline);
  } catch { /* An unavailable current record leaves the submit uncorrelated. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return false;
}
