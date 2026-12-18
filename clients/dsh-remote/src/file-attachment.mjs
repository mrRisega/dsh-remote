import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const limit = 8 * 1024 * 1024;
const error = status => ({ status, body: Buffer.alloc(0) });
const seqNumber = n => Number.isSafeInteger(n) && n >= 0;

// Only a file block from this user's visible message can authorize the object.
// Looking up the page ending at that event also supports long conversations.
async function referenced({ sessionId, seq, attachmentId, bytes }, rpc) {
  const args = { request: { address: { kind: "session", sessionId }, throughSeq: seq, maxMessages: 2 } };
  let page;
  try {
    page = await rpc("session/page", args);
  } catch (e) {
    if (!e?.unavailable && e?.status !== 404 &&
        !["method-not-found", "gateway/method-unavailable", "gateway/invocation-unavailable",
          "gateway/service-unavailable", "gateway/definition-unavailable"].includes(e?.code)) throw e;
    page = await rpc("session/events", args);
  }
  return Array.isArray(page?.records) && page.records.some(record => {
    const event = record?.event;
    if (record?.type !== "event" || event?.type !== "user/message" || event.seq !== seq ||
        (event.surfaceOp != null && event.surfaceOp !== "append")) return false;
    const { source, content } = event.data || {};
    return (source == null || source.kind === "user") && Array.isArray(content) &&
      content.some(block => block?.type === "file" && !block.hidden &&
        block.attachment?.attachmentId === attachmentId && block.attachment.bytes === bytes);
  });
}

// Called only after opening an authenticated E2EE envelope. DSH's image RPC
// doesn't serve general file objects. Accept no path, name or directory hint.
export async function readFileAttachment(input, { rpc, home = process.env.DSH_HOME || join(homedir(), ".dsh") }) {
  const { sessionId, seq, attachmentId, bytes } = input || {};
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/.test(sessionId) ||
      typeof attachmentId !== "string" || !/^sha256:[a-f0-9]{64}$/.test(attachmentId) ||
      !seqNumber(bytes) || !seqNumber(seq) || Object.keys(input).length !== 4) return error(400);
  if (bytes > limit) return error(413);
  try {
    if (!await referenced(input, rpc)) return error(404);
  } catch {
    return error(502);
  }
  const digest = attachmentId.slice(7);
  let fd;
  try {
    const target = join(await realpath(home), "attachments", "v1", "file-objects", digest.slice(0, 2), digest);
    if (await realpath(target) !== target || !(await lstat(target)).isFile()) return error(404);
    fd = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await fd.stat();
    if (!stat.isFile() || stat.size !== bytes) return error(404);
    const body = Buffer.alloc(bytes);
    for (let offset = 0; offset < bytes;) {
      const { bytesRead } = await fd.read(body, offset, bytes - offset, offset);
      if (!bytesRead) return error(404);
      offset += bytesRead;
    }
    if (createHash("sha256").update(body).digest("hex") !== digest) return error(404);
    return { status: 200, body };
  } catch {
    return error(404);
  } finally {
    await fd?.close().catch(() => {});
  }
}
