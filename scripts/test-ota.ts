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
const { cleanFirmwareName, decodeTeensyHex, firmwareFile, inspectFirmware } = await import("../src/ota.ts");

function image(mark = "fw_esp32", size = 4096): Buffer {
  const bytes = Buffer.alloc(size, 0x11);
  bytes[0] = 0xe9;
  Buffer.from(mark).copy(bytes, 64);
  return bytes;
}

function hexLine(count: number, address: number, type: number, data: Buffer): string {
  let sum = count + ((address >> 8) & 0xff) + (address & 0xff) + type;
  let body = "";
  for (const byte of data) {
    sum += byte;
    body += byte.toString(16).padStart(2, "0").toUpperCase();
  }
  const checksum = (0x100 - (sum & 0xff)) & 0xff;
  return `:${count.toString(16).padStart(2, "0").toUpperCase()}${address.toString(16).padStart(4, "0").toUpperCase()}${type.toString(16).padStart(2, "0").toUpperCase()}${body}${checksum.toString(16).padStart(2, "0").toUpperCase()}\n`;
}

function teensyHex(mark = "fw_teensy41"): Buffer {
  const payload = Buffer.alloc(1024, 0xff);
  Buffer.from(mark).copy(payload, 64);
  let text = hexLine(2, 0, 4, Buffer.from([0x60, 0x00]));
  for (let offset = 0; offset < payload.length; offset += 16) {
    text += hexLine(16, offset, 0, payload.subarray(offset, offset + 16));
  }
  text += hexLine(0, 0, 1, Buffer.alloc(0));
  return Buffer.from(text, "ascii");
}

assert.equal(cleanFirmwareName("Ota.ino.bin"), "Ota.ino.bin");
assert.equal(cleanFirmwareName("My Board.bin"), "MyBoard.bin");
assert.equal(cleanFirmwareName("firmware.bootloader.bin"), null);
assert.equal(cleanFirmwareName("sketch.partitions.bin"), null);
assert.equal(cleanFirmwareName("firmware.merged.bin"), null);
assert.equal(cleanFirmwareName("notes.txt"), null);
assert.equal(cleanFirmwareName("WidgetlabTeensy.ino.hex"), "WidgetlabTeensy.ino.hex");
assert.equal(inspectFirmware("app.bin", Buffer.from([0xe9, 1, 0, 0])).ok, false);
const bad = image();
bad[0] = 0x00;
const badInspect = inspectFirmware("app.bin", bad);
assert.equal(badInspect.ok, false);
if (!badInspect.ok) assert.equal(badInspect.error, "That file is not an ESP32 or ESP8266 application binary.");
const plain = image();
plain.fill(0x11, 64, 80);
plain[0] = 0xe9;
const unmarked = inspectFirmware("app.bin", plain);
assert.equal(unmarked.ok, false);
const esp32File = inspectFirmware("Ota.ino.bin", image());
assert.equal(esp32File.ok, true);
if (esp32File.ok) assert.equal(esp32File.platform, "esp32");
const esp8266File = inspectFirmware("Ota.ino.bin", image("fw_esp8266"));
assert.equal(esp8266File.ok, true);
if (esp8266File.ok) assert.equal(esp8266File.platform, "esp8266");
const both = image();
Buffer.from("fw_esp8266").copy(both, 96);
const mixed = inspectFirmware("Ota.ino.bin", both);
assert.equal(mixed.ok, false);
const decoded = decodeTeensyHex(teensyHex());
assert.equal("image" in decoded, true);
if ("image" in decoded) {
  assert.equal(decoded.image.length, 1024);
  assert.equal(decoded.image.subarray(64, 75).toString("ascii"), "fw_teensy41");
}
const teensyFile = inspectFirmware("OtaTeensy.ino.hex", teensyHex());
assert.equal(teensyFile.ok, true);
if (teensyFile.ok) assert.equal(teensyFile.platform, "teensy41");
const teensyBin = inspectFirmware("sketch.bin", image("fw_teensy41"));
assert.equal(teensyBin.ok, false);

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
  const data = (await res.json()) as {
    error?: string;
    key?: { id: number; key: string };
    keys?: { id: number; board: string | null; firmware: { md5: string; name: string; platform: string; applied_at: string | null; reported_md5: string | null } | null }[];
  };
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
  const data = (await res.json()) as { error?: string; firmware?: { md5: string; name: string; size: number; platform: string } };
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
assert.equal(saved.data.firmware?.platform, "esp32");
assert.equal(saved.data.firmware?.size, bytes.length);
assert.equal(existsSync(firmwareFile(id)), true);

const unnamed = await fetch(base + "/hw/ota", { headers: { "x-boxio-key": secret } });
const unnamedBody = (await unnamed.json()) as { update?: boolean };
assert.equal(unnamed.status, 200);
assert.equal(unnamedBody.update, false);

const different = "ab".repeat(16);
const wrongBoard = await fetch(base + `/hw/ota?md5=${different}&board=teensy41`, { headers: { "x-boxio-key": secret } });
const wrongBoardBody = (await wrongBoard.json()) as { update?: boolean };
assert.equal(wrongBoardBody.update, false);
const noBoard = await fetch(base + `/hw/ota?md5=${different}`, { headers: { "x-boxio-key": secret } });
const noBoardBody = (await noBoard.json()) as { update?: boolean };
assert.equal(noBoardBody.update, false);
const offer = await fetch(base + `/hw/ota?md5=${different}&board=esp32`, { headers: { "x-boxio-key": secret } });
const offerBody = (await offer.json()) as { update?: boolean; size?: number; md5?: string; name?: string; platform?: string };
assert.equal(offer.status, 200);
assert.equal(offerBody.update, true);
assert.equal(offerBody.size, bytes.length);
assert.equal(offerBody.md5, md5);
assert.equal(offerBody.name, "Ota.ino.bin");
assert.equal(offerBody.platform, "esp32");

const waiting = await json("GET", "/api/keys", owner);
assert.equal(waiting.data.keys?.[0]?.firmware?.reported_md5, different);
assert.equal(waiting.data.keys?.[0]?.firmware?.applied_at, null);

const refusedBin = await fetch(base + "/hw/ota/bin?board=teensy41", { headers: { "x-boxio-key": secret } });
assert.equal(refusedBin.status, 404);
const bin = await fetch(base + "/hw/ota/bin?board=esp32", { headers: { "x-boxio-key": secret } });
const downloaded = Buffer.from(await bin.arrayBuffer());
assert.equal(bin.status, 200);
assert.equal(bin.headers.get("content-type"), "application/octet-stream");
assert.equal(bin.headers.get("x-boxio-md5"), md5);
assert.equal(bin.headers.get("x-boxio-platform"), "esp32");
assert.equal(downloaded.equals(bytes), true);

const otherKey = await json("POST", "/api/keys", other, { name: "Other" });
const otherSecret = otherKey.data.key!.key;
const foreign = await fetch(base + "/hw/ota/bin", { headers: { "x-boxio-key": otherSecret } });
assert.equal(foreign.status, 404);
const missingKey = await fetch(base + "/hw/ota/bin");
assert.equal(missingKey.status, 401);

const installed = await fetch(base + `/hw/ota?md5=${md5}&board=esp32`, { headers: { "x-boxio-key": secret } });
const installedBody = (await installed.json()) as { update?: boolean };
assert.equal(installedBody.update, false);
const afterInstall = await json("GET", "/api/keys", owner);
const benchAfter = afterInstall.data.keys?.find((key) => key.id === id);
assert.equal(benchAfter?.board, "esp32");
assert.equal(benchAfter?.firmware?.reported_md5, md5);
assert.ok(benchAfter?.firmware?.applied_at);

const same = await send(owner, id, "Ota.ino.bin", bytes);
assert.equal(same.status, 200);
const still = await json("GET", "/api/keys", owner);
assert.ok(still.data.keys?.find((key) => key.id === id)?.firmware?.applied_at, "sending the same file keeps the installed state");

await json("DELETE", `/api/keys/${id}/firmware`, owner);
const cleared = await json("GET", "/api/keys", owner);
assert.equal(cleared.data.keys?.find((key) => key.id === id)?.firmware, null);
assert.equal(existsSync(firmwareFile(id)), false);
const gone = await fetch(base + "/hw/ota/bin?board=esp32", { headers: { "x-boxio-key": secret } });
assert.equal(gone.status, 404);

const again = await send(owner, id, "Ota.ino.bin", bytes);
assert.equal(again.status, 200);
const hexOnEsp = await send(owner, id, "OtaTeensy.ino.hex", teensyHex());
assert.equal(hexOnEsp.status, 400);
assert.match(hexOnEsp.data.error ?? "", /ESP32/);

const teen = await json("POST", "/api/keys", owner, { name: "Bench Teensy" });
const teenId = teen.data.key!.id;
const teenSecret = teen.data.key!.key;
const ping = await fetch(base + "/hw/ping?board=teensy41", { headers: { "x-boxio-key": teenSecret } });
const pingBody = (await ping.json()) as { board?: string };
assert.equal(ping.status, 200);
assert.equal(pingBody.board, "teensy41");
const espOnTeen = await send(owner, teenId, "Ota.ino.bin", image());
assert.equal(espOnTeen.status, 400);
assert.match(espOnTeen.data.error ?? "", /Teensy 4\.1/);
const hexBytes = teensyHex();
const hexMd5 = createHash("md5").update(hexBytes).digest("hex");
const hexSaved = await send(owner, teenId, "OtaTeensy.ino.hex", hexBytes);
assert.equal(hexSaved.status, 200);
assert.equal(hexSaved.data.firmware?.platform, "teensy41");
const hexToEsp = await fetch(base + `/hw/ota?md5=${"cd".repeat(16)}&board=esp32`, { headers: { "x-boxio-key": teenSecret } });
const hexToEspBody = (await hexToEsp.json()) as { update?: boolean };
assert.equal(hexToEspBody.update, false);
const hexOffer = await fetch(base + `/hw/ota?md5=${"0".repeat(32)}&board=teensy41`, { headers: { "x-boxio-key": teenSecret } });
const hexOfferBody = (await hexOffer.json()) as { update?: boolean; platform?: string; md5?: string };
assert.equal(hexOfferBody.update, true);
assert.equal(hexOfferBody.platform, "teensy41");
assert.equal(hexOfferBody.md5, hexMd5);
const hexBin = await fetch(base + "/hw/ota/bin?board=esp32", { headers: { "x-boxio-key": teenSecret } });
assert.equal(hexBin.status, 404);
const hexDownload = await fetch(base + "/hw/ota/bin?board=teensy41", { headers: { "x-boxio-key": teenSecret } });
assert.equal(hexDownload.status, 200);
assert.equal(Buffer.from(await hexDownload.arrayBuffer()).equals(hexBytes), true);

const avr = await json("POST", "/api/keys", owner, { name: "Uno" });
await fetch(base + "/hw/ping?board=avr", { headers: { "x-boxio-key": avr.data.key!.key } });
const avrFile = await send(owner, avr.data.key!.id, "Ota.ino.bin", image());
assert.equal(avrFile.status, 400);
assert.match(avrFile.data.error ?? "", /cannot install firmware/);
await fetch(base + "/hw/ping?board=not-a-board", { headers: { "x-boxio-key": avr.data.key!.key } });
const avrStill = await json("GET", "/api/keys", owner);
assert.equal(avrStill.data.keys?.find((key) => key.id === avr.data.key!.id)?.board, "avr");

await json("DELETE", `/api/keys/${id}`, owner);
assert.equal(existsSync(firmwareFile(id)), false);

server.close();
console.log("ota ok");
