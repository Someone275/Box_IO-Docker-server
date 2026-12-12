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

export interface FirmwareStatus {
  name: string;
  size: number;
  md5: string;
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

/**
 * Keep the stored name to the application binary. Bootloader, partition, and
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
  if (!cleaned.toLowerCase().endsWith(".bin") || cleaned.length > 64) return null;
  return cleaned;
}

export function firmwareImageProblem(bytes: Buffer): string | null {
  if (bytes.length < OTA_MIN_BYTES) return "That file is too small to be a compiled sketch.";
  if (bytes.length > OTA_MAX_BYTES) return "That file is larger than 8 MB.";
  if (bytes[0] !== ESP_IMAGE_MAGIC) {
    return "That file is not an ESP32 or ESP8266 application binary.";
  }
  return null;
}

function rowStatus(row: FirmwareRow): FirmwareStatus {
  return {
    name: row.filename,
    size: row.size,
    md5: row.md5,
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
    .prepare("SELECT id FROM device_keys WHERE id = ? AND user_id = ?")
    .get(deviceKeyId, userId) as { id: number } | undefined;
  if (!owned) return { ok: false, status: 404, error: "Key not found" };
  const name = cleanFirmwareName(filename);
  if (!name) {
    return {
      ok: false,
      status: 400,
      error: "Send the sketch .bin. Bootloader, partition, and merged files are not application firmware.",
    };
  }
  const problem = firmwareImageProblem(bytes);
  if (problem) return { ok: false, status: 400, error: problem };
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
    `INSERT INTO ota_firmware (device_key_id, filename, size, md5, stored_at, applied_at, reported_md5, reported_at)
     VALUES (?, ?, ?, ?, datetime('now'), ?, NULL, NULL)
     ON CONFLICT(device_key_id) DO UPDATE SET
       filename = excluded.filename,
       size = excluded.size,
       md5 = excluded.md5,
       stored_at = datetime('now'),
       applied_at = excluded.applied_at`,
  ).run(deviceKeyId, name, bytes.length, md5, appliedAt);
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

/** What the module should do. A matching sketch MD5 means this file is already running. */
export function otaOffer(deviceKeyId: number, rawMd5: string): {
  update: boolean;
  size?: number;
  md5?: string;
  name?: string;
} {
  const row = db.prepare("SELECT * FROM ota_firmware WHERE device_key_id = ?").get(deviceKeyId) as
    | FirmwareRow
    | undefined;
  const md5 = reportedMd5(rawMd5);
  if (md5) {
    db.prepare(
      "UPDATE ota_firmware SET reported_md5 = ?, reported_at = datetime('now') WHERE device_key_id = ?",
    ).run(md5, deviceKeyId);
  }
  if (!row || !existsSync(firmwareFile(deviceKeyId))) return { update: false };
  if (md5 && md5 === row.md5) {
    if (!row.applied_at) {
      db.prepare("UPDATE ota_firmware SET applied_at = datetime('now') WHERE device_key_id = ?").run(deviceKeyId);
    }
    return { update: false };
  }
  if (!md5) return { update: false };
  return { update: true, size: row.size, md5: row.md5, name: row.filename };
}

export function sendFirmware(deviceKeyId: number, res: Response): boolean {
  const row = db.prepare("SELECT size, md5 FROM ota_firmware WHERE device_key_id = ?").get(deviceKeyId) as
    | { size: number; md5: string }
    | undefined;
  const path = firmwareFile(deviceKeyId);
  if (!row || !existsSync(path)) return false;
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Length", String(row.size));
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Connection", "close");
  res.setHeader("X-BoxIO-MD5", row.md5);
  createReadStream(path).pipe(res);
  return true;
}
