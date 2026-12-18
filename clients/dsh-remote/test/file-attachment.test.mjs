import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileAttachment } from "../src/file-attachment.mjs";

test("read only a committed session file with an exact digest, size and event", async t => {
  const home = await mkdtemp(join(tmpdir(), "dsh-attachment-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const body = Buffer.from("project archive");
  const digest = createHash("sha256").update(body).digest("hex");
  const bucket = join(home, "attachments", "v1", "file-objects", digest.slice(0, 2));
  await mkdir(bucket, { recursive: true });
  const file = join(bucket, digest);
  await writeFile(file, body);
  const attachment = { attachmentId: "sha256:" + digest, bytes: body.length };
  const input = { sessionId: "s1", seq: 21, ...attachment };
  const data = { content: [{ type: "file", attachment }] };
  const rpc = async (method, { request }) => {
    assert.equal(method, "session/page");
    assert.equal(request.address.kind, "session");
    if (request.address.sessionId !== input.sessionId || request.throughSeq !== input.seq) return { records: [] };
    return { records: [{ type: "event", event: { type: "user/message", seq: input.seq, data } }] };
  };
  const run = (opts = {}) => readFileAttachment({ ...input, ...opts }, { home, rpc });
  assert.deepEqual(await run(), { status: 200, body });
  const alias = async (method, args) => {
    if (method === "session/page") throw Object.assign(new Error(), { code: "gateway/invocation-unavailable" });
    assert.equal(method, "session/events");
    return rpc("session/page", args);
  };
  assert.deepEqual(await readFileAttachment(input, { home, rpc: alias }), { status: 200, body });
  const rejected = async method => {
    assert.equal(method, "session/page");
    throw Object.assign(new Error(), { status: 403 });
  };
  assert.equal((await readFileAttachment(input, { home, rpc: rejected })).status, 502);
  for (const other of [{ sessionId: "s2" }, { seq: 9 }, { bytes: 1 }, { path: file }, { attachmentId: "../secret" }]) {
    const result = await run(other);
    assert.ok(result.status >= 400);
    assert.equal(result.body.length, 0);
  }
  assert.equal((await run({ bytes: 8388609 })).status, 413);
  data.content[0].hidden = true;
  assert.equal((await run()).status, 404);
  data.content[0].hidden = false;
  data.source = { kind: "system" };
  assert.equal((await run()).status, 404);
  data.source = { kind: "user" };
  await writeFile(file, Buffer.alloc(body.length, 1));
  assert.equal((await run()).status, 404);
  await rm(file);
  await writeFile(join(home, "outside"), body);
  await symlink(join(home, "outside"), file);
  assert.equal((await run()).status, 404);
});
