import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { Server } from "node:http";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "boxio-ota-"));

const { createWebRouter } = await import("../src/webapi.ts");
const { createDeviceRouter } = await import("../src/device.ts");
const { createUser, signToken } = await import("../src/auth.ts");
const { cleanFirmwareName, firmwareFile, firmwareImageProblem } = await import("../src/ota.ts");

function image(size = 4096): Buffer {
  const bytes = Buffer.alloc(size, 0x11);
  bytes[0] = 0xe9;
  return bytes;
}

assert.equal(cleanFirmwareName("Ota.ino.bin"), "Ota.ino.bin");
assert.equal(cleanFirmwareName("My Board.bin"), "MyBoard.bin");
assert.equal(cleanFirmwareName("firmware.bootloader.bin"), null);
assert.equal(cleanFirmwareName("sketch.partitions.bin"), null);
assert.equal(cleanFirmwareName("firmware.merged.bin"), null);
assert.equal(cleanFirmwareName("notes.txt"), null);
assert.equal(firmwareImageProblem(Buffer.from([0xe9, 1, 0, 0])), "That file is too small to be a compiled sketch.");
const bad = image();
bad[0] = 0x00;
assert.equal(firmwareImageProblem(bad), "That file is not an ESP32 or ESP8266 application binary.");
assert.equal(firmwareImageProblem(image()), null);

const app = express();
app.use(express.json());
app.use("/api", createWebRouter());
app.use("/hw", createDeviceRouter());
app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const status = typeof error === "object" && error && "status" in error ? Number((error as { status?: number }).status) : 500;
  res.status(status || 500).json({ error: error instanceof Error ? error.message : "Request failed" });
});

const server: Server = await new Promise((resolve) => {
  const started = app.listen(0, "127.0.0.1", () => resolve(started));
});
const address = server.address();
const port = typeof address === "object" && address ? address.port : 0;
const base = `http://127.0.0.1:${port}`;

const ownerId = createUser("ota-owner", "secret1", "", "admin");
const otherId = createUser("ota-other", "secret1", "", "user");
const viewerId = createUser("ota-viewer", "secret1", "", "viewer");
void otherId;
void viewerId;
const owner = signToken({ id: ownerId, username: "ota-owner", role: "admin" });
const other = signToken({ id: otherId, username: "ota-other", role: "user" });
const viewer = signToken({ id: viewerId, username: "ota-viewer", role: "viewer" });

async function json(method: string, path: string, token: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json()) as { error?: string; key?: { id: number; key: string }; keys?: { firmware: { md5: string; name: string; applied_at: string | null; reported_md5: string | null } | null }[] };
  return { status: res.status, data };
}

async function send(token: string, id: number, name: string, bytes: Buffer) {
  const res = await fetch(base + `/api/keys/${id}/firmware`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/octet-stream",
      "x-firmware-name": name,
    },
    body: bytes,
  });
  const data = (await res.json()) as { error?: string; firmware?: { md5: string; name: string; size: number } };
  return { status: res.status, data };
}

const created = await json("POST", "/api/keys", owner, { name: "Bench ESP32" });
assert.equal(created.status, 200);
const id = created.data.key!.id;
const secret = created.data.key!.key;
const bytes = image();
const md5 = createHash("md5").update(bytes).digest("hex");

const listed = await json("GET", "/api/keys", owner);
assert.equal(listed.data.keys?.[0]?.firmware, null);

const rejectedName = await send(owner, id, "app.bootloader.bin", bytes);
assert.equal(rejectedName.status, 400);
assert.equal(existsSync(firmwareFile(id)), false);

const rejectedMagic = await send(owner, id, "app.bin", bad);
assert.equal(rejectedMagic.status, 400);

const stolen = await send(other, id, "app.bin", bytes);
assert.equal(stolen.status, 404);

const viewerSend = await send(viewer, id, "app.bin", bytes);
assert.equal(viewerSend.status, 403);

const saved = await send(owner, id, "Ota.ino.bin", bytes);
assert.equal(saved.status, 200);
assert.equal(saved.data.firmware?.md5, md5);
assert.equal(saved.data.firmware?.name, "Ota.ino.bin");
assert.equal(saved.data.firmware?.size, bytes.length);
assert.equal(existsSync(firmwareFile(id)), true);

const unnamed = await fetch(base + "/hw/ota", { headers: { "x-boxio-key": secret } });
const unnamedBody = (await unnamed.json()) as { update?: boolean };
assert.equal(unnamed.status, 200);
assert.equal(unnamedBody.update, false);

const different = "ab".repeat(16);
const offer = await fetch(base + `/hw/ota?md5=${different}`, { headers: { "x-boxio-key": secret } });
const offerBody = (await offer.json()) as { update?: boolean; size?: number; md5?: string; name?: string };
assert.equal(offer.status, 200);
assert.equal(offerBody.update, true);
assert.equal(offerBody.size, bytes.length);
assert.equal(offerBody.md5, md5);
assert.equal(offerBody.name, "Ota.ino.bin");

const waiting = await json("GET", "/api/keys", owner);
assert.equal(waiting.data.keys?.[0]?.firmware?.reported_md5, different);
assert.equal(waiting.data.keys?.[0]?.firmware?.applied_at, null);

const bin = await fetch(base + "/hw/ota/bin", { headers: { "x-boxio-key": secret } });
const downloaded = Buffer.from(await bin.arrayBuffer());
assert.equal(bin.status, 200);
assert.equal(bin.headers.get("content-type"), "application/octet-stream");
assert.equal(bin.headers.get("x-boxio-md5"), md5);
assert.equal(downloaded.equals(bytes), true);

const otherKey = await json("POST", "/api/keys", other, { name: "Other" });
const otherSecret = otherKey.data.key!.key;
const foreign = await fetch(base + "/hw/ota/bin", { headers: { "x-boxio-key": otherSecret } });
assert.equal(foreign.status, 404);
const missingKey = await fetch(base + "/hw/ota/bin");
assert.equal(missingKey.status, 401);

const installed = await fetch(base + `/hw/ota?md5=${md5}`, { headers: { "x-boxio-key": secret } });
const installedBody = (await installed.json()) as { update?: boolean };
assert.equal(installedBody.update, false);
const afterInstall = await json("GET", "/api/keys", owner);
assert.equal(afterInstall.data.keys?.[0]?.firmware?.reported_md5, md5);
assert.ok(afterInstall.data.keys?.[0]?.firmware?.applied_at);

const same = await send(owner, id, "Ota.ino.bin", bytes);
assert.equal(same.status, 200);
const still = await json("GET", "/api/keys", owner);
assert.ok(still.data.keys?.[0]?.firmware?.applied_at, "sending the same file keeps the installed state");

await json("DELETE", `/api/keys/${id}/firmware`, owner);
const cleared = await json("GET", "/api/keys", owner);
assert.equal(cleared.data.keys?.[0]?.firmware, null);
assert.equal(existsSync(firmwareFile(id)), false);
const gone = await fetch(base + "/hw/ota/bin", { headers: { "x-boxio-key": secret } });
assert.equal(gone.status, 404);

const again = await send(owner, id, "Ota.ino.bin", bytes);
assert.equal(again.status, 200);
await json("DELETE", `/api/keys/${id}`, owner);
assert.equal(existsSync(firmwareFile(id)), false);

server.close();
console.log("ota ok");
