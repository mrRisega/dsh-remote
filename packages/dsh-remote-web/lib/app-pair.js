import { createECDH, createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Pairing QR codes must be generated locally. The plugin ships without
// dependencies. Only byte mode, version 8, EC level M and mask 0 are used.
function parity(data) {
  function mul(a, b) {
    let value = 0;
    while (b) {
      if (b & 1) value ^= a;
      a = (a << 1) ^ (a >= 128 ? 0x11d : 0);
      b >>= 1;
    }
    return value;
  }
  let poly = [1], root = 1;
  for (let i = 0; i < 22; i++) {
    const next = [...poly, 0];
    poly.forEach((value, j) => { next[j + 1] ^= mul(value, root); });
    poly = next;
    root = mul(root, 2);
  }
  const work = [...data, ...Array(22).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const factor = work[i];
    poly.forEach((v, j) => { work[i + j] ^= mul(factor, v); });
  }
  return work.slice(-22);
}

export function pairMatrix(text) {
  const bytes = Buffer.from(text);
  if (bytes.length > 152) throw new Error("invalid QR length");
  const data = [0x40 | (bytes.length >> 4), (bytes.length & 15) << 4];
  for (const b of bytes) {
    data[data.length - 1] |= b >> 4;
    data.push((b & 15) << 4);
  }
  for (let i = 0; data.length < 154; i++) data.push(i % 2 ? 0x11 : 0xec);
  const blocks = [data.slice(0, 38), data.slice(38, 76), data.slice(76, 115), data.slice(115)];
  const words = [];
  for (const group of [blocks, blocks.map(parity)]) {
    for (let i = 0; i < group[3].length; i++) {
      for (const row of group) if (i < row.length) words.push(row[i]);
    }
  }

  const n = 49;
  const matrix = Array.from({ length: n }, () => Array(n));
  const put = (x, y, bit) => { if (x >= 0 && y >= 0 && x < n && y < n) matrix[y][x] = Number(bit); };
  for (let i = 0; i < n; i++) {
    put(6, i, !(i % 2));
    put(i, 6, !(i % 2));
  }
  for (const [x, y] of [[3, 3], [45, 3], [3, 45]]) {
    for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) {
      const radius = Math.max(Math.abs(i), Math.abs(j));
      put(x + i, y + j, radius !== 2 && radius !== 4);
    }
  }
  for (const [x, y] of [[24, 6], [6, 24], [24, 24], [42, 24], [24, 42], [42, 42]]) {
    for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) {
      put(x + i, y + j, Math.max(Math.abs(i), Math.abs(j)) !== 1);
    }
  }
  // BCH codewords for version 8 and the M/0 format, repeated on both sides.
  for (let i = 0; i < 18; i++) {
    const x = n - 11 + (i % 3), y = Math.floor(i / 3), bit = (0x085bc >> i) & 1;
    put(x, y, bit);
    put(y, x, bit);
  }
  for (let i = 0; i < 15; i++) {
    const bit = (0x5412 >> i) & 1;
    put(8, i < 6 ? i : i < 8 ? i + 1 : n - 15 + i, bit);
    put(i < 8 ? n - i - 1 : i === 8 ? 7 : 14 - i, 8, bit);
  }
  put(8, n - 8, 1);
  let bit = 0, up = true;
  for (let x = n - 1; x > 0; x -= 2, up = !up) {
    if (x === 6) x--;
    for (let row = 0; row < n; row++) {
      const y = up ? n - 1 - row : row;
      for (const col of [x, x - 1]) {
        if (matrix[y][col] !== undefined) continue;
        const value = (words[bit >> 3] >> (7 - (bit % 8))) & 1;
        put(col, y, value ^ ((col + y) % 2 === 0));
        bit++;
      }
    }
  }
  return matrix;
}

function qrDataUrl(text) {
  let path = "";
  pairMatrix(text).forEach((row, y) => row.forEach((bit, x) => {
    if (bit) path += `M${x + 4} ${y + 4}h1v1h-1z`;
  }));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 57 57" shape-rendering="crispEdges"><rect width="57" height="57" fill="white"/><path d="${path}"/></svg>`;
  return "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
}

// The bridge holds an ephemeral private key in RAM. Only a public key, a
// one-way lookup ID and expiry cross the filesystem boundary.
export function issuePairCode(dir, deviceId, key, expiresAt) {
  const state = JSON.parse(readFileSync(join(dir, ".e2ee-state.json"), "utf8"));
  const expires = Math.min(expiresAt, Date.now() + 120000);
  if (state.enabled !== true || state.pairing?.device !== deviceId ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{1,63}$/.test(deviceId) || !/^[A-Za-z0-9_-]{32}$/.test(key) ||
      !Number.isSafeInteger(expires) || expires <= Date.now()) throw new Error("pair unavailable");
  const ephemeral = createECDH("prime256v1");
  const pub = ephemeral.generateKeys("base64url", "compressed");
  const secret = ephemeral.computeSecret(Buffer.from(state.pairing.pub, "base64url"));
  const payload = `DSH1.${deviceId}.${key}.${secret.toString("base64url")}`;
  secret.fill(0);
  const id = createHash("sha256").update(payload).digest("base64url");
  const qr = qrDataUrl(payload);
  const file = join(dir, ".app-pair-v1.json"), tmp = file + "." + randomUUID();
  try {
    writeFileSync(tmp, JSON.stringify({ id, pub, deviceId, expires }), { flag: "wx", mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { qr, expires };
}
