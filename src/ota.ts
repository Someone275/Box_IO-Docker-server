import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Response } from "express";
import { dataDir, db } from "./db.js";

/** ESP32 and ESP8266 application images start with this byte. */
const ESP_IMAGE_MAGIC = 0xe9;
/** A real sketch image is larger than a header. The cap covers an 8 MB module. */
export const OTA_MAX_BYTES = 8 * 1024 * 1024;
const OTA_MIN_BYTES = 1024;
/** Teensy 4.1 program flash starts here. The HEX file has to cover this address. */
const TEENSY_BASE = 0x60000000;
/** Leave room to buffer the new sketch above the one that is running. */
const TEENSY_MAX_IMAGE = 2 * 1024 * 1024;

/** Strings the OTA sketch keeps in the image so the file names its own module. */
const FIRMWARE_MARK: Record<FirmwarePlatform, string> = {
  esp32: "fw_esp32",
  esp8266: "fw_esp8266",
  teensy41: "fw_teensy41",
};

const BOARDS = [
  "esp32",
  "esp8266",
  "teensy41",
  "teensy40",
  "teensymm",
  "teensy36",
  "teensy35",
  "teensy32",
  "teensy31",
  "teensylc",
  "samd",
  "sam",
  "megaavr",
  "avr",
  "other",
] as const;

export type DeviceBoard = (typeof BOARDS)[number];
export type FirmwarePlatform = "esp32" | "esp8266" | "teensy41";

export interface FirmwareStatus {
  name: string;
  size: number;
  md5: string;
  platform: string;
  stored_at: string;
  applied_at: string | null;
  reported_md5: string | null;
  reported_at: string | null;
}

interface FirmwareRow {
  device_key_id: number;
  filename: string;
  size: number;
  md5: string;
  platform: string;
  stored_at: string;
  applied_at: string | null;
  reported_md5: string | null;
  reported_at: string | null;
}

function otaDir(): string {
  const dir = join(dataDir, "ota");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function firmwareFile(deviceKeyId: number): string {
  return join(otaDir(), `${deviceKeyId}.bin`);
}

export function boardLabel(board: string): string {
  switch (board) {
    case "esp32":
      return "ESP32";
    case "esp8266":
      return "ESP8266";
    case "esp":
      return "ESP32 or ESP8266";
    case "teensy41":
      return "Teensy 4.1";
    case "teensy40":
      return "Teensy 4.0";
    case "teensymm":
      return "Teensy MicroMod";
    case "teensy36":
      return "Teensy 3.6";
    case "teensy35":
      return "Teensy 3.5";
    case "teensy32":
      return "Teensy 3.2";
    case "teensy31":
      return "Teensy 3.1";
    case "teensylc":
      return "Teensy LC";
    case "samd":
      return "SAMD";
    case "sam":
      return "SAM";
    case "megaavr":
      return "MegaAVR";
    case "avr":
      return "AVR";
    default:
      return "another module";
  }
}

export function cleanBoard(raw: string): DeviceBoard | null {
  const board = raw.trim().toLowerCase();
  return (BOARDS as readonly string[]).includes(board) ? (board as DeviceBoard) : null;
}

export function canInstallFirmware(board: string): board is FirmwarePlatform {
  return board === "esp32" || board === "esp8266" || board === "teensy41";
}

/** A stored file may be offered only to the module it names. Legacy rows say "esp". */
export function platformsMatch(stored: string, board: string): boolean {
  if (stored === board) return true;
  return stored === "esp" && (board === "esp32" || board === "esp8266");
}

export function rememberBoard(deviceKeyId: number, raw: string): DeviceBoard | null {
  const board = cleanBoard(raw);
  if (!board) return null;
  db.prepare("UPDATE device_keys SET board = ? WHERE id = ?").run(board, deviceKeyId);
  return board;
}

/**
 * Keep the stored name to the application file. Bootloader, partition, and
 * merged images also start with the ESP magic byte, and flashing one of those
 * as the application replaces the running sketch with the wrong image.
 */
export function cleanFirmwareName(raw: string): string | null {
  const base = raw.replace(/\\/g, "/").split("/").pop()?.trim() ?? "";
  const lower = base.toLowerCase();
  if (!base || lower.includes("bootloader") || lower.includes("partition") || lower.includes("merged")) {
    return null;
  }
  const cleaned = base.replace(/[^A-Za-z0-9._-]/g, "");
  const ext = cleaned.toLowerCase();
  if ((!ext.endsWith(".bin") && !ext.endsWith(".hex")) || cleaned.length > 64) return null;
  return cleaned;
}

function marksIn(bytes: Buffer): FirmwarePlatform[] {
  const found: FirmwarePlatform[] = [];
  for (const platform of ["esp32", "esp8266", "teensy41"] as const) {
    if (bytes.includes(Buffer.from(FIRMWARE_MARK[platform]))) found.push(platform);
  }
  return found;
}

function hexByte(text: string, index: number): number | null {
  if (index + 2 > text.length) return null;
  const value = Number.parseInt(text.slice(index, index + 2), 16);
  return Number.isNaN(value) ? null : value;
}

/** Intel HEX for a Teensy 4.1 image, decoded to the bytes that land in program flash. */
export function decodeTeensyHex(bytes: Buffer): { image: Buffer } | { error: string } {
  const reject = "That file is not a Teensy 4.1 hex file.";
  let upper = 0;
  let eof = false;
  let min = Number.POSITIVE_INFINITY;
  let max = -1;
  const chunks: { address: number; data: Buffer }[] = [];
  for (const rawLine of bytes.toString("latin1").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith(":") || line.length < 11 || line.length % 2 !== 1) return { error: reject };
    const count = hexByte(line, 1);
    const addrHi = hexByte(line, 3);
    const addrLo = hexByte(line, 5);
    const type = hexByte(line, 7);
    if (count == null || addrHi == null || addrLo == null || type == null) return { error: reject };
    if (line.length !== 11 + count * 2) return { error: reject };
    let sum = count + addrHi + addrLo + type;
    const data = Buffer.alloc(count);
    for (let i = 0; i < count; i++) {
      const byte = hexByte(line, 9 + i * 2);
      if (byte == null) return { error: reject };
      data[i] = byte;
      sum += byte;
    }
    const checksum = hexByte(line, 9 + count * 2);
    if (checksum == null || ((sum + checksum) & 0xff) !== 0) return { error: reject };
    if (type === 0x00) {
      const address = (upper << 16) + ((addrHi << 8) | addrLo);
      chunks.push({ address, data });
      if (address < min) min = address;
      if (address + count > max) max = address + count;
    } else if (type === 0x01) {
      eof = true;
    } else if (type === 0x04) {
      if (count !== 2) return { error: reject };
      upper = (data[0] << 8) | data[1];
    } else if (type === 0x03 || type === 0x05) {
      // Start address. The program bytes are the data records.
    } else {
      return { error: reject };
    }
  }
  if (!eof || max < 0) return { error: reject };
  if (min !== TEENSY_BASE) return { error: "That hex file does not start at the Teensy 4.1 program address." };
  const span = max - TEENSY_BASE;
  if (span > TEENSY_MAX_IMAGE) return { error: "That Teensy hex file is larger than 2 MB." };
  if (span < OTA_MIN_BYTES) return { error: "That file is too small to be a compiled sketch." };
  const image = Buffer.alloc(span, 0xff);
  for (const chunk of chunks) {
    if (chunk.address < TEENSY_BASE || chunk.address + chunk.data.length > TEENSY_BASE + image.length) {
      return { error: "That hex file writes outside the Teensy 4.1 program." };
    }
    chunk.data.copy(image, chunk.address - TEENSY_BASE);
  }
  return { image };
}

export function inspectFirmware(
  filename: string,
  bytes: Buffer,
): { ok: true; name: string; platform: FirmwarePlatform } | { ok: false; error: string } {
  const name = cleanFirmwareName(filename);
  if (!name) {
    return {
      ok: false,
      error: "Send the sketch .bin or Teensy .hex. Bootloader, partition, and merged files are not application firmware.",
    };
  }
  if (bytes.length < OTA_MIN_BYTES) return { ok: false, error: "That file is too small to be a compiled sketch." };
  if (bytes.length > OTA_MAX_BYTES) return { ok: false, error: "That file is larger than 8 MB." };
  const lower = name.toLowerCase();
  let image = bytes;
  if (lower.endsWith(".hex")) {
    const decoded = decodeTeensyHex(bytes);
    if ("error" in decoded) return { ok: false, error: decoded.error };
    image = decoded.image;
  } else if (bytes[0] !== ESP_IMAGE_MAGIC) {
    return { ok: false, error: "That file is not an ESP32 or ESP8266 application binary." };
  }
  const found = marksIn(image);
  if (found.length !== 1) {
    return {
      ok: false,
      error:
        found.length === 0
          ? "This file does not say which module it was built for. Turn BOXIO_OTA on, then export the compiled file again."
          : "This file names more than one module.",
    };
  }
  const platform = found[0];
  if (lower.endsWith(".hex") && platform !== "teensy41") {
    return { ok: false, error: "That hex file is not a Teensy 4.1 sketch." };
  }
  if (lower.endsWith(".bin") && platform === "teensy41") {
    return { ok: false, error: "A Teensy 4.1 sketch is a .hex file, not a .bin file." };
  }
  return { ok: true, name, platform };
}

function rowStatus(row: FirmwareRow): FirmwareStatus {
  return {
    name: row.filename,
    size: row.size,
    md5: row.md5,
    platform: row.platform,
    stored_at: row.stored_at,
    applied_at: row.applied_at,
    reported_md5: row.reported_md5,
    reported_at: row.reported_at,
  };
}

export function firmwareStatus(deviceKeyId: number): FirmwareStatus | null {
  const row = db.prepare("SELECT * FROM ota_firmware WHERE device_key_id = ?").get(deviceKeyId) as
    | FirmwareRow
    | undefined;
  return row ? rowStatus(row) : null;
}

export function saveFirmware(
  userId: number,
  deviceKeyId: number,
  filename: string,
  bytes: Buffer,
): { ok: true; firmware: FirmwareStatus } | { ok: false; status: number; error: string } {
  const owned = db
    .prepare("SELECT id, board FROM device_keys WHERE id = ? AND user_id = ?")
    .get(deviceKeyId, userId) as { id: number; board: string | null } | undefined;
  if (!owned) return { ok: false, status: 404, error: "Key not found" };
  const inspected = inspectFirmware(filename, bytes);
  if (!inspected.ok) return { ok: false, status: 400, error: inspected.error };
  if (owned.board) {
    if (!canInstallFirmware(owned.board)) {
      return {
        ok: false,
        status: 400,
        error: `This key last reported ${boardLabel(owned.board)}. That module cannot install firmware over the air.`,
      };
    }
    if (owned.board !== inspected.platform) {
      return {
        ok: false,
        status: 400,
        error: `This key last reported ${boardLabel(owned.board)}. Send a file built for that module.`,
      };
    }
  }
  const md5 = createHash("md5").update(bytes).digest("hex");
  const previous = db.prepare("SELECT md5, applied_at FROM ota_firmware WHERE device_key_id = ?").get(deviceKeyId) as
    | { md5: string; applied_at: string | null }
    | undefined;
  const appliedAt = previous && previous.md5 === md5 ? previous.applied_at : null;
  const dir = otaDir();
  const finalPath = join(dir, `${deviceKeyId}.bin`);
  const tempPath = join(dir, `${deviceKeyId}.bin.tmp`);
  writeFileSync(tempPath, bytes);
  renameSync(tempPath, finalPath);
  db.prepare(
    `INSERT INTO ota_firmware (device_key_id, filename, size, md5, platform, stored_at, applied_at, reported_md5, reported_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'), ?, NULL, NULL)
     ON CONFLICT(device_key_id) DO UPDATE SET
       filename = excluded.filename,
       size = excluded.size,
       md5 = excluded.md5,
       platform = excluded.platform,
       stored_at = datetime('now'),
       applied_at = excluded.applied_at`,
  ).run(deviceKeyId, inspected.name, bytes.length, md5, inspected.platform, appliedAt);
  const firmware = firmwareStatus(deviceKeyId);
  if (!firmware) return { ok: false, status: 500, error: "Could not store the firmware" };
  return { ok: true, firmware };
}

export function removeFirmware(deviceKeyId: number): void {
  rmSync(firmwareFile(deviceKeyId), { force: true });
  rmSync(join(otaDir(), `${deviceKeyId}.bin.tmp`), { force: true });
  db.prepare("DELETE FROM ota_firmware WHERE device_key_id = ?").run(deviceKeyId);
}

function reportedMd5(raw: string): string | null {
  const md5 = raw.trim().toLowerCase();
  return /^[a-f0-9]{32}$/.test(md5) ? md5 : null;
}

/** What the module should do. The file is offered only when the reported board matches it. */
export function otaOffer(
  deviceKeyId: number,
  rawMd5: string,
  rawBoard: string,
): {
  update: boolean;
  size?: number;
  md5?: string;
  name?: string;
  platform?: string;
} {
  const board = rememberBoard(deviceKeyId, rawBoard);
  const row = db.prepare("SELECT * FROM ota_firmware WHERE device_key_id = ?").get(deviceKeyId) as
    | FirmwareRow
    | undefined;
  if (!row || !existsSync(firmwareFile(deviceKeyId))) return { update: false };
  if (!board || !platformsMatch(row.platform, board)) return { update: false };
  if (row.platform === "esp") {
    db.prepare("UPDATE ota_firmware SET platform = ? WHERE device_key_id = ?").run(board, deviceKeyId);
    row.platform = board;
  }
  const md5 = reportedMd5(rawMd5);
  if (md5) {
    db.prepare(
      "UPDATE ota_firmware SET reported_md5 = ?, reported_at = datetime('now') WHERE device_key_id = ?",
    ).run(md5, deviceKeyId);
  }
  if (md5 && md5 === row.md5) {
    if (!row.applied_at) {
      db.prepare("UPDATE ota_firmware SET applied_at = datetime('now') WHERE device_key_id = ?").run(deviceKeyId);
    }
    return { update: false };
  }
  if (!md5) return { update: false };
  return { update: true, size: row.size, md5: row.md5, name: row.filename, platform: row.platform };
}

export function sendFirmware(deviceKeyId: number, res: Response, rawBoard: string): boolean {
  const row = db.prepare("SELECT size, md5, platform FROM ota_firmware WHERE device_key_id = ?").get(deviceKeyId) as
    | { size: number; md5: string; platform: string }
    | undefined;
  const path = firmwareFile(deviceKeyId);
  const board = cleanBoard(rawBoard);
  if (!row || !board || !platformsMatch(row.platform, board) || !existsSync(path)) return false;
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Length", String(row.size));
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Connection", "close");
  res.setHeader("X-BoxIO-MD5", row.md5);
  res.setHeader("X-BoxIO-Platform", row.platform === "esp" ? board : row.platform);
  createReadStream(path).pipe(res);
  return true;
}
