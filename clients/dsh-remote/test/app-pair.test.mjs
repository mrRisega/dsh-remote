import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { issuePairCode, pairMatrix } from "../../../packages/dsh-remote-web/lib/app-pair.js";
import { writeE2eeStateFile } from "../e2ee-client.mjs";

const dir = await mkdtemp(path.join(os.tmpdir(), "dsh-app-pair-"));
after(() => rm(dir, { recursive: true, force: true }));
const device = process.env.DSH_BRIDGE_DEVICE_ID = "dev-app";
process.env.DSH_BRIDGE_CONFIG = path.join(dir, ".dsh-config.json");
const { createAppPair } = await import("../dsh-bridge.mjs");

test("本机专用码使用标准二维码 V8/M、字节模式、mask 0", () => {
  const fixture = "DSH1.dev-app." + "a".repeat(32) + "." + "b".repeat(43);
  // Reference from qrcode.create([{ data: fixture, mode: "byte" }], { version: 8, errorCorrectionLevel: "M", maskPattern: 0 }).
  const bits = Buffer.from(pairMatrix(fixture).flat());
  assert.equal(createHash("sha256").update(bits).digest("hex"),
    "1b6a6ea11206136aeeddbfd6cac17cb961502e76fb30d86d0019bf411efcae6b");
  assert.throws(() => pairMatrix("x".repeat(153)));
});

test("临时授权无明文钥匙，绑定设备，刷新使旧码失效，禁止重复使用", async () => {
  const link = createAppPair(dir, device);
  const grant = path.join(dir, ".app-pair-v1.json");
  const readGrant = async () => JSON.parse(await readFile(grant, "utf8"));
  const ticket = randomBytes(24).toString("base64url");
  const service = { enabled: true, mk: randomBytes(32), salt: randomBytes(16).toString("base64url"), epoch: 1 };
  writeE2eeStateFile(dir, { enabled: true, pairing: link.pairing });
  const issue = () => issuePairCode(dir, device, ticket, Date.now() + 600000);
  assert.throws(() => issuePairCode(dir, "dev-other", ticket, Date.now() + 30000));
  assert.throws(() => issuePairCode(dir, device, ticket, Date.now() - 1));
  const first = issue();
  const prev = await readGrant();
  assert.deepEqual(Object.keys(prev).sort(), ["deviceId", "expires", "id", "pub"]);
  assert.equal(JSON.stringify(prev).includes(ticket), false);
  assert.ok(first.expires <= Date.now() + 120000);
  issue();
  const current = await readGrant();
  assert.notEqual(current.id, prev.id);
  assert.equal(link.redeem(prev.id, service), null);
  assert.equal(link.redeem(current.id, { ...service, enabled: false }), null);
  const encrypted = link.redeem(current.id, service);
  assert.deepEqual(Object.keys(encrypted).sort(), ["iv", "sealed", "v"]);
  assert.equal(Buffer.from(encrypted.sealed, "base64url").length, 48);
  assert.equal(link.redeem(current.id, service), null);
  await writeFile(grant, JSON.stringify({ ...current, expires: Date.now() - 1 }));
  assert.equal(link.redeem(current.id, service), null);
});
