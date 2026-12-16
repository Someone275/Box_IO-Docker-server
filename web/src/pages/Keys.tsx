import { useEffect, useRef, useState } from "react";
import { Copy, Pencil, Plus, Trash2, ArrowUpFromLine } from "lucide-react";
import { api } from "@/lib/api";
import type { DeviceFirmware, DeviceKey } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

const selectClass = "h-10 w-full rounded-lg border border-line bg-bg px-3 text-sm";

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatWhen(value: string | null): string {
  if (!value) return "";
  const date = new Date(value.replace(" ", "T") + "Z");
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function boardLabel(board: string | null | undefined): string {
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
      return "Waiting for board";
  }
}

function firmwareFits(firmware: DeviceFirmware, board: string | null | undefined): boolean {
  if (!board) return false;
  if (firmware.platform === board) return true;
  return firmware.platform === "esp" && (board === "esp32" || board === "esp8266");
}

function firmwareLabel(firmware: DeviceFirmware, board: string | null | undefined): string {
  if (board && !firmwareFits(firmware, board)) {
    return `Held back. This file is for ${boardLabel(firmware.platform)}, and the module reported ${boardLabel(board)}.`;
  }
  if (!board) return "Waiting for the module to report its board";
  if (firmware.reported_md5 && firmware.reported_md5 === firmware.md5) return "Installed on the module";
  if (!firmware.reported_at) return "Waiting for the module to check in";
  return "The module is still on other firmware. It downloads this file on its next check.";
}

export function KeysPage() {
  const [keys, setKeys] = useState<DeviceKey[]>([]);
  const [name, setName] = useState("ESP32 living room");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<number | null>(null);
  const [renameId, setRenameId] = useState<number | null>(null);
  const [renameName, setRenameName] = useState("");
  const [targetId, setTargetId] = useState<number | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [sending, setSending] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  async function load() {
    try {
      const data = await api.get<{ keys: DeviceKey[] }>("/api/keys");
      setKeys(data.keys);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load keys");
    }
  }

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (keys.length === 0) {
      setTargetId(null);
      return;
    }
    if (targetId == null || !keys.some((key) => key.id === targetId)) setTargetId(keys[0].id);
  }, [keys, targetId]);

  async function create() {
    try {
      await api.post("/api/keys", { name });
      setOpen(false);
      setName("ESP32 living room");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create key");
    }
  }

  async function remove(id: number) {
    if (!confirm("Delete this device key? Hardware using it will disconnect.")) return;
    await api.del(`/api/keys/${id}`);
    await load();
  }

  const target = keys.find((key) => key.id === targetId) ?? null;

  async function send() {
    if (!target || !file) return;
    setSending(true);
    setError("");
    try {
      await api.sendFirmware(target.id, file);
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send firmware");
    } finally {
      setSending(false);
    }
  }

  async function clearFirmware(id: number) {
    if (!confirm("Remove this firmware? The module will keep the sketch it is running.")) return;
    try {
      await api.del(`/api/keys/${id}/firmware`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove firmware");
    }
  }

  async function rename() {
    const name = renameName.trim();
    if (renameId == null || !name) return;
    try {
      await api.put(`/api/keys/${renameId}`, { name });
      setRenameId(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not rename key");
    }
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Device keys</h1>
          <p className="text-sm text-muted">
            Arduino firmware identifies itself with a key. Generate one per board and paste it
            into <span className="font-mono text-ink">BoxIO.begin(...)</span>.
          </p>
        </div>
        <Button onClick={() => setOpen(true)}>
          <Plus size={16} />
          Generate key
        </Button>
      </div>
      <Card>
        <CardContent className="space-y-4 py-4">
          <div>
            <h2 className="text-lg font-semibold">Over the air</h2>
            <p className="mt-1 text-sm text-muted">
              Send the compiled file for the module that reported itself on this key. An ESP32 or ESP8266 takes
              its application <span className="font-mono text-ink">.bin</span>. A Teensy 4.1 takes the{" "}
              <span className="font-mono text-ink">.hex</span> from Export Compiled Binary. The sketch has to
              turn OTA on with <span className="font-mono text-ink">#define BOXIO_OTA 1</span> before the
              library include, and the server offers the file only when the reported board matches that file.
              Leave the line out and the update code stays off the board. On ESP32, the partition scheme has to
              include an OTA slot.
            </p>
          </div>
          {keys.length === 0 ? (
            <p className="text-sm text-muted">Generate a device key before sending firmware.</p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
              <div className="space-y-2">
                <Label htmlFor="ota-key">Device key</Label>
                <select
                  id="ota-key"
                  className={selectClass}
                  value={targetId ?? ""}
                  onChange={(e) => setTargetId(Number(e.target.value))}
                >
                  {keys.map((key) => (
                    <option key={key.id} value={key.id}>
                      {key.name} · {key.online ? "Online" : "Offline"}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="ota-file">Compiled file</Label>
                <input
                  id="ota-file"
                  ref={fileRef}
                  type="file"
                  accept=".bin,.hex,application/octet-stream"
                  className="flex h-10 w-full items-center text-sm text-muted file:mr-3 file:h-8 file:rounded-lg file:border-0 file:bg-panel-2 file:px-3 file:text-sm file:text-ink"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                />
              </div>
              <Button className="shrink-0 whitespace-nowrap" disabled={!target || !file || sending} onClick={() => void send()}>
                <ArrowUpFromLine size={16} />
                {sending ? "Sending" : "Send"}
              </Button>
            </div>
          )}
          {target?.firmware && (
            <div className="rounded-lg border border-line px-3 py-3 text-sm">
              <div className="font-medium">{target.firmware.name}</div>
              <div className="mt-1 text-muted">
                {formatSize(target.firmware.size)} · stored {formatWhen(target.firmware.stored_at)}
              </div>
              <div className="mt-1">
                {boardLabel(target.firmware.platform)} · {firmwareLabel(target.firmware, target.board)}
              </div>
              <div className="mt-1 break-all font-mono text-xs text-muted">{target.firmware.md5}</div>
              <Button className="mt-3" variant="secondary" size="sm" onClick={() => void clearFirmware(target.id)}>
                <Trash2 size={14} />
                Remove firmware
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
      {error && <p className="text-sm text-danger">{error}</p>}
      {keys.length === 0 ? (
        <Card>
          <CardContent className="py-12 text-center text-sm text-muted">
            No keys yet. Generate one, then put it in your sketch along with this server’s
            address and port 5923.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {keys.map((key) => (
            <Card key={key.id}>
              <CardContent className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <div className="font-medium">{key.name}</div>
                    <Badge tone={key.online ? "ok" : "muted"}>{key.online ? "Online" : "Offline"}</Badge>
                    <Badge tone="muted">{boardLabel(key.board)}</Badge>
                  </div>
                  <div className="mt-1 break-all font-mono text-xs text-muted">{key.key}</div>
                  <div className="mt-1 text-xs text-muted">
                    Last seen: {key.last_seen || "never"}
                  </div>
                  {key.firmware && (
                    <div className="mt-1 text-xs text-muted">
                      Firmware: {key.firmware.name} · {firmwareLabel(key.firmware, key.board)}
                    </div>
                  )}
                  <div className="mt-1 break-all font-mono text-xs text-muted">
                    {window.location.origin}/public/{key.key}/V0
                  </div>
                </div>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setRenameId(key.id);
                      setRenameName(key.name);
                    }}
                  >
                    <Pencil size={14} />
                    Rename
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={async () => {
                      await navigator.clipboard.writeText(key.key);
                      setCopied(key.id);
                      setTimeout(() => setCopied(null), 1500);
                    }}
                  >
                    <Copy size={14} />
                    {copied === key.id ? "Copied" : "Copy"}
                  </Button>
                  <Button variant="danger" size="sm" onClick={() => void remove(key.id)}>
                    <Trash2 size={14} />
                    Delete
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Dialog open={renameId != null} onOpenChange={(next) => { if (!next) setRenameId(null); }}>
        <DialogContent>
          <DialogTitle>Rename device key</DialogTitle>
          <DialogDescription>The key itself stays the same. Sketches keep working.</DialogDescription>
          <div className="mt-4 space-y-3">
            <Label>Device name</Label>
            <Input value={renameName} onChange={(e) => setRenameName(e.target.value)} />
            <Button className="w-full" onClick={() => void rename()}>
              Save name
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Generate device key</DialogTitle>
          <DialogDescription>Name the hardware so you can tell keys apart later.</DialogDescription>
          <div className="mt-4 space-y-3">
            <Label>Device name</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
            <Button className="w-full" onClick={() => void create()}>
              Generate
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
