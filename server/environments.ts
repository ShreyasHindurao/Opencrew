import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  BrowserProfile,
  EnvironmentCostSummary,
  EnvironmentDetail,
  EnvironmentInfo,
  EnvironmentOperation,
  EnvironmentProviderStatus,
  EnvironmentQuota,
  EnvironmentSettingsView,
  EnvironmentSnapshot,
  EnvironmentScreenshot,
  EnvCapabilities,
  ProvisioningPlanInput,
  ProvisioningPreview,
  ProvisioningRun,
  ProvisioningStep,
  VpsHost,
} from "../shared/types.ts";
import type { Store } from "./store.ts";
import type { EventHub } from "./events.ts";
import type { ArtifactService } from "./artifacts.ts";
import type { Logger } from "./logger.ts";
import { AppError } from "./store.ts";
import { ensureBotWorkspace } from "./tools.ts";
import { hashViewerToken, newViewerSecret, type BrowserService } from "./browser.ts";

type Row = Record<string, any>;

// ── Errors and provider contract ───────────────────────────────

export class EnvError extends Error {
  status: number;
  code: string;
  constructor(status: number, message: string, code = "env_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ProviderRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface VpsAccess {
  host: string;
  port: number;
  sshUser: string;
  keyPath: string;
  knownHostsPath: string;
}

export interface ProviderContext {
  env: {
    id: string;
    name: string;
    spec: Record<string, any>;
    externalId: string | null;
    endpoint: string | null;
    previewUrl: string | null;
    workspaceDir: string;
    persistentVolumeId: string | null;
  };
  dataDir: string;
  secrets: { cloudToken?: string; vps?: VpsAccess };
}

export interface ProviderCreateResult {
  externalId?: string | null;
  endpoint?: string | null;
  previewUrl?: string | null;
  persistentVolumeId?: string | null;
  details?: Record<string, unknown>;
}

export interface ProviderProbe {
  available: boolean;
  reason: string;
  details?: Record<string, unknown>;
}

export interface ProviderMetrics {
  cpuPercent: number | null;
  memoryMb: number | null;
  diskMb: number | null;
  extra?: Record<string, unknown>;
}

export interface ProviderFileEntry {
  name: string;
  path: string;
  type: "file" | "dir";
  size: number | null;
}

export interface EnvironmentInputAction {
  type: "click" | "move" | "type" | "key" | "scroll";
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaY?: number;
}

export interface EnvironmentProvider {
  kind: string;
  label: string;
  capabilities(): EnvCapabilities;
  probe(): Promise<ProviderProbe>;
  create(ctx: ProviderContext): Promise<ProviderCreateResult>;
  start(ctx: ProviderContext): Promise<void>;
  stop(ctx: ProviderContext): Promise<void>;
  destroy(ctx: ProviderContext): Promise<void>;
  status(ctx: ProviderContext): Promise<{ state: string; detail?: string }>;
  snapshot(ctx: ProviderContext): Promise<{ snapshotId: string }>;
  restore(ctx: ProviderContext, snapshotId: string): Promise<ProviderCreateResult>;
  screenshot(ctx: ProviderContext): Promise<{ dataUrl: string; width: number | null; height: number | null }>;
  input(ctx: ProviderContext, action: EnvironmentInputAction): Promise<void>;
  exec(ctx: ProviderContext, command: string[]): Promise<{ output: string }>;
  fileList(ctx: ProviderContext, path: string): Promise<ProviderFileEntry[]>;
  fileRead(ctx: ProviderContext, path: string): Promise<string>;
  fileWrite(ctx: ProviderContext, path: string, content: string): Promise<void>;
  fileDelete(ctx: ProviderContext, path: string): Promise<void>;
  metrics(ctx: ProviderContext): Promise<ProviderMetrics>;
  costEstimate(spec: Record<string, any>): { hourlyUsd: number | null; source: "rate-card" | "unknown" };
}

// ── Process helpers ────────────────────────────────────────────

export function runProcess(
  command: string,
  args: string[],
  opts: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv; stdin?: string; maxBytes?: number } = {},
): Promise<ProviderRunResult> {
  return new Promise((resolveRun) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      resolveRun({ code: null, stdout: "", stderr: `Could not start “${command}”.`, timedOut: false });
      return;
    }
    const max = opts.maxBytes ?? 256 * 1024;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut });
    };
    const collect = (buf: Buffer, target: Buffer[], isErr: boolean) => {
      const current = isErr ? err.reduce((n, b) => n + b.length, 0) : outLen;
      if (current >= max) return;
      const slice = buf.subarray(0, Math.max(0, max - current));
      target.push(slice);
      if (!isErr) outLen += slice.length;
    };
    child.stdout?.on("data", (b: Buffer) => collect(b, out, false));
    child.stderr?.on("data", (b: Buffer) => collect(b, err, true));
    child.on("error", (e) => {
      err.push(Buffer.from(e.message));
      finish(null);
    });
    child.on("close", (code) => finish(code));
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      setTimeout(() => finish(null), 500);
    }, opts.timeoutMs ?? 15_000);
    try {
      if (opts.stdin !== undefined && child.stdin) child.stdin.end(opts.stdin);
      else child.stdin?.end();
    } catch {
      // ignore
    }
  });
}

function needOk(res: ProviderRunResult, what: string): string {
  if (res.timedOut) throw new EnvError(504, `${what} timed out.`);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 400);
    throw new EnvError(500, `${what} failed${detail ? `: ${detail}` : "."}`);
  }
  return res.stdout.trim();
}

function safeJoin(root: string, rel: string): string {
  const base = resolve(root);
  const clean = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  const target = resolve(base, clean);
  if (target !== base && !target.startsWith(base + sep)) throw new EnvError(400, "That path leaves the environment folder.");
  return target;
}

function parseMemoryMb(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

function parseCpus(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0.25, Math.min(8, Math.round(n * 100) / 100));
}

// ── Local host provider ────────────────────────────────────────

const LOCAL_PS_SCREENSHOT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
if ($b.Width -le 0 -or $b.Height -le 0) { Write-Error "No display session."; exit 2 }
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
$bmp.Save($env:OPENCREW_SHOT, [System.Drawing.Imaging.ImageFormat]::Png)
Write-Output "$($b.Width)x$($b.Height)"
`.trim();

const LOCAL_PS_INPUT = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class OCNative {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$type = $env:OPENCREW_INPUT_TYPE
if ($type -eq 'click' -or $type -eq 'move') {
  $x = [int]$env:OPENCREW_X; $y = [int]$env:OPENCREW_Y
  [OCNative]::SetCursorPos($x, $y) | Out-Null
  if ($type -eq 'click') {
    Start-Sleep -Milliseconds 60
    [OCNative]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [OCNative]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  }
} elseif ($type -eq 'type') {
  [System.Windows.Forms.SendKeys]::SendWait($env:OPENCREW_TEXT)
} elseif ($type -eq 'key') {
  [System.Windows.Forms.SendKeys]::SendWait($env:OPENCREW_TEXT)
} elseif ($type -eq 'scroll') {
  $d = [int]$env:OPENCREW_Y
  [OCNative]::mouse_event(0x0800, 0, 0, [uint32]([BitConverter]::ToUInt32([BitConverter]::GetBytes($d), 0)), [UIntPtr]::Zero)
}
`.trim();

class LocalProvider implements EnvironmentProvider {
  kind = "local";
  label = "Local computer (this server)";
  private service: EnvironmentService;

  constructor(service: EnvironmentService) {
    this.service = service;
  }

  capabilities(): EnvCapabilities {
    return { desktop: true, shell: true, screenshot: process.platform === "win32" || process.platform === "darwin" || process.platform === "linux", input: process.platform === "win32" || process.platform === "darwin" || process.platform === "linux", browser: true, persistentDisk: true, snapshot: false, metrics: false };
  }

  async probe(): Promise<ProviderProbe> {
    const base: Record<string, unknown> = { platform: process.platform, arch: process.arch };
    if (!this.service.localEnabled()) {
      return { available: false, reason: "Local computer use is off. The owner must turn on explicit opt-in in computer settings.", details: base };
    }
    if (process.platform === "win32") return { available: true, reason: "Windows desktop session available.", details: base };
    if (process.platform === "darwin") return { available: true, reason: "macOS display available.", details: base };
    if (process.platform === "linux") {
      const display = process.env.DISPLAY || process.env.WAYLAND_DISPLAY;
      if (!display) return { available: false, reason: "No display session was found (DISPLAY is not set). Headless Linux hosts cannot use the local computer.", details: base };
      return { available: true, reason: "Linux display session available. X11 commands (xdotool, ImageMagick import) are needed for input and screen capture.", details: { ...base, display } };
    }
    return { available: false, reason: `Platform “${process.platform}” is not supported for local computer use.`, details: base };
  }

  costEstimate(): { hourlyUsd: number | null; source: "rate-card" | "unknown" } {
    return { hourlyUsd: 0, source: "rate-card" };
  }

  async create(ctx: ProviderContext): Promise<ProviderCreateResult> {
    if (!this.service.localEnabled()) throw new EnvError(403, "Local computer use is off. Turn on explicit opt-in first.");
    const probe = await this.probe();
    if (!probe.available) throw new EnvError(400, probe.reason);
    mkdirSync(safeJoin(ctx.env.workspaceDir, "."), { recursive: true });
    return { externalId: `local:${process.platform}`, endpoint: "host", details: probe.details };
  }

  async start(): Promise<void> {
    // The host computer is already running; starting just re-enables agent access.
  }

  async stop(): Promise<void> {
    // Stopping keeps the host computer on and turns off agent access to it.
  }

  async destroy(): Promise<void> {
    // Never shut down or change the user's host desktop.
  }

  async status(ctx: ProviderContext): Promise<{ state: string; detail?: string }> {
    return { state: "running", detail: `Host desktop (${process.platform}), workspace ${ctx.env.workspaceDir}` };
  }

  async snapshot(): Promise<{ snapshotId: string }> {
    throw new EnvError(400, "Local host computers do not support snapshots.");
  }

  async restore(): Promise<ProviderCreateResult> {
    throw new EnvError(400, "Local host computers do not support restore.");
  }

  async screenshot(ctx: ProviderContext): Promise<{ dataUrl: string; width: number | null; height: number | null }> {
    const tmp = join(ctx.dataDir, "environments", "tmp");
    mkdirSync(tmp, { recursive: true });
    const out = join(tmp, `local-shot-${randomUUID().slice(0, 8)}.png`);
    try {
      if (process.platform === "win32") {
        const res = await runProcess("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", LOCAL_PS_SCREENSHOT], {
          timeoutMs: 20_000,
          env: { ...process.env, OPENCREW_SHOT: out },
        });
        const size = needOk(res, "Screen capture");
        const [w, h] = size.split("x").map(Number);
        const data = readFileSync(out);
        return { dataUrl: `data:image/png;base64,${data.toString("base64")}`, width: Number.isFinite(w) ? w : null, height: Number.isFinite(h) ? h : null };
      }
      if (process.platform === "darwin") {
        needOk(await runProcess("screencapture", ["-x", out], { timeoutMs: 15_000 }), "Screen capture");
        const data = readFileSync(out);
        return { dataUrl: `data:image/png;base64,${data.toString("base64")}`, width: null, height: null };
      }
      const res = await runProcess("import", ["-window", "root", out], { timeoutMs: 15_000, env: process.env });
      if (res.code !== 0) throw new EnvError(400, "Screen capture needs ImageMagick (import) on Linux.");
      const data = readFileSync(out);
      return { dataUrl: `data:image/png;base64,${data.toString("base64")}`, width: null, height: null };
    } catch (err) {
      if (err instanceof EnvError) throw err;
      throw new EnvError(500, "Screen capture failed. Check that this server has an active display session.");
    } finally {
      try {
        unlinkSync(out);
      } catch {
        // ignore
      }
    }
  }

  async input(_ctx: ProviderContext, action: EnvironmentInputAction): Promise<void> {
    const type = action.type;
    if (process.platform === "win32") {
      const env: NodeJS.ProcessEnv = { ...process.env, OPENCREW_INPUT_TYPE: type };
      if (type === "click" || type === "move") {
        env.OPENCREW_X = String(Math.round(Number(action.x) || 0));
        env.OPENCREW_Y = String(Math.round(Number(action.y) || 0));
      } else if (type === "type") {
        env.OPENCREW_TEXT = String(action.text ?? "").slice(0, 2000);
      } else if (type === "key") {
        const map: Record<string, string> = { Enter: "{ENTER}", Tab: "{TAB}", Escape: "{ESC}", Backspace: "{BACKSPACE}", Delete: "{DELETE}", ArrowDown: "{DOWN}", ArrowUp: "{UP}", ArrowLeft: "{LEFT}", ArrowRight: "{RIGHT}" };
        env.OPENCREW_TEXT = map[String(action.key ?? "")] ?? String(action.key ?? "").slice(0, 40);
        if (!env.OPENCREW_TEXT) throw new EnvError(400, "key is required.");
      } else if (type === "scroll") {
        env.OPENCREW_Y = String(Math.round(Number(action.deltaY) || 0));
      } else {
        throw new EnvError(400, "Unknown input action.");
      }
      needOk(await runProcess("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", LOCAL_PS_INPUT], { timeoutMs: 15_000, env }), "Input action");
      return;
    }
    if (process.platform === "darwin") {
      const script = (() => {
        if (type === "click" || type === "move") return `tell application "System Events" to click at {${Math.round(Number(action.x) || 0)}, ${Math.round(Number(action.y) || 0)}}`;
        if (type === "type") return `tell application "System Events" to keystroke ${JSON.stringify(String(action.text ?? "").slice(0, 2000))}`;
        if (type === "key") return `tell application "System Events" to key code ${Math.round(Number(action.key) || 36)}`;
        return `tell application "System Events" to scroll`;
      })();
      needOk(await runProcess("osascript", ["-e", script], { timeoutMs: 15_000 }), "Input action (macOS may ask for Accessibility permission)");
      return;
    }
    if (process.platform === "linux") {
      let args: string[];
      if (type === "click") args = ["mousemove", String(Math.round(Number(action.x) || 0)), String(Math.round(Number(action.y) || 0)), "click", "1"];
      else if (type === "move") args = ["mousemove", String(Math.round(Number(action.x) || 0)), String(Math.round(Number(action.y) || 0))];
      else if (type === "type") args = ["type", "--delay", "20", "--", String(action.text ?? "").slice(0, 2000)];
      else if (type === "key") args = ["key", String(action.key ?? "")];
      else if (type === "scroll") args = ["click", String(Number(action.deltaY ?? 0) > 0 ? 5 : 4)];
      else throw new EnvError(400, "Unknown input action.");
      const res = await runProcess("xdotool", args, { timeoutMs: 15_000 });
      if (res.code !== 0) throw new EnvError(400, "Input on Linux needs xdotool with an X11 display.");
      return;
    }
    throw new EnvError(400, `Input is not supported on platform “${process.platform}”.`);
  }

  async exec(_ctx: ProviderContext, command: string[]): Promise<{ output: string }> {
    if (!Array.isArray(command) || command.length === 0) throw new EnvError(400, "command is required.");
    const res = await runProcess(command[0], command.slice(1), { timeoutMs: 20_000 });
    return { output: `${res.stdout}${res.stderr}`.trim().slice(0, 20_000) };
  }

  async fileList(ctx: ProviderContext, rel: string): Promise<ProviderFileEntry[]> {
    const dir = safeJoin(ctx.env.workspaceDir, rel || ".");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map((name) => {
      const full = join(dir, name);
      const st = statSync(full);
      return { name, path: relative(ctx.env.workspaceDir, full).split(sep).join("/"), type: st.isDirectory() ? "dir" : "file", size: st.isDirectory() ? null : st.size };
    });
  }

  async fileRead(ctx: ProviderContext, rel: string): Promise<string> {
    const full = safeJoin(ctx.env.workspaceDir, rel);
    if (!existsSync(full) || !statSync(full).isFile()) throw new EnvError(404, "File not found in the environment folder.");
    return readFileSync(full, "utf8").slice(0, 200_000);
  }

  async fileWrite(ctx: ProviderContext, rel: string, content: string): Promise<void> {
    const full = safeJoin(ctx.env.workspaceDir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }

  async fileDelete(ctx: ProviderContext, rel: string): Promise<void> {
    const full = safeJoin(ctx.env.workspaceDir, rel);
    if (full === resolve(ctx.env.workspaceDir)) throw new EnvError(400, "Cannot delete the environment folder itself.");
    rmSync(full, { recursive: true, force: true });
  }

  async metrics(): Promise<ProviderMetrics> {
    return { cpuPercent: null, memoryMb: null, diskMb: null, extra: { note: "Host metrics are not collected." } };
  }
}

// ── Container provider (Docker or Podman) ──────────────────────

class ContainerProvider implements EnvironmentProvider {
  kind = "container";
  label = "Local VM desktop (Docker or Podman)";
  private service: EnvironmentService;

  constructor(service: EnvironmentService) {
    this.service = service;
  }

  capabilities(): EnvCapabilities {
    return { desktop: true, shell: true, screenshot: true, input: true, browser: true, persistentDisk: true, snapshot: true, metrics: true };
  }

  async binary(): Promise<string | null> {
    const configured = (this.service.getSetting("env.docker_bin") ?? "").trim();
    const candidates = configured ? [configured] : ["docker", "podman"];
    for (const bin of candidates) {
      const res = await runProcess(bin, ["--version"], { timeoutMs: 5000 });
      if (res.code === 0) return bin;
    }
    return null;
  }

  async probe(): Promise<ProviderProbe> {
    const bin = await this.binary();
    if (!bin) return { available: false, reason: "Docker or Podman was not found on this server. Install one and start its daemon." };
    const res = await runProcess(bin, ["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 8000 });
    if (res.code !== 0) {
      return { available: false, reason: `“${bin}” is installed but its daemon is not reachable. Start Docker Desktop or the Docker/Podman service.`, details: { binary: bin, error: (res.stderr || "").trim().slice(0, 200) } };
    }
    return { available: true, reason: `${bin} is ready (server ${res.stdout.trim()}).`, details: { binary: bin, server: res.stdout.trim(), image: this.service.getSetting("env.container_image") || "dorowu/ubuntu-desktop-lxde-vnc:latest" } };
  }

  private async docker(args: string[]): Promise<ProviderRunResult> {
    const bin = await this.binary();
    if (!bin) throw new EnvError(400, "Docker or Podman is not available on this server.");
    return runProcess(bin, args, { timeoutMs: 60_000 });
  }

  private name(ctx: ProviderContext): string {
    return ctx.env.externalId || `oc-env-${ctx.env.id}`;
  }

  private image(ctx: ProviderContext): string {
    return String(ctx.env.spec.image || this.service.getSetting("env.container_image") || "dorowu/ubuntu-desktop-lxde-vnc:latest");
  }

  private runArgs(ctx: ProviderContext, name: string, image: string): string[] {
    const mem = parseMemoryMb(ctx.env.spec.memoryMb, 2048, 512, 32768);
    const cpus = parseCpus(ctx.env.spec.cpus, 1);
    const volume = ctx.env.persistentVolumeId || `oc-vol-${ctx.env.id}`;
    return [
      "run",
      "-d",
      "--name",
      name,
      "--hostname",
      `oc-${ctx.env.id.slice(0, 8)}`,
      "--user",
      "1000:1000",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "512",
      "--memory",
      `${mem}m`,
      "--cpus",
      String(cpus),
      "--network",
      ctx.env.spec.network === "bridge" ? "bridge" : "bridge",
      "-p",
      "127.0.0.1::80",
      "-v",
      `${volume}:/home/ubuntu`,
      "--label",
      `opencrew.env=${ctx.env.id}`,
      image,
    ];
  }

  private async publishPreview(ctx: ProviderContext, name: string): Promise<string | null> {
    const res = await this.docker(["port", name, "80/tcp"]);
    if (res.code !== 0) return null;
    const line = res.stdout.split(/\r?\n/).find((l) => l.includes("127.0.0.1"));
    if (!line) return null;
    const port = line.split(":").pop();
    if (!port || !/^\d+$/.test(port)) return null;
    return `http://127.0.0.1:${port}/vnc.html?autoconnect=1&resize=scale`;
  }

  costEstimate(): { hourlyUsd: number | null; source: "rate-card" | "unknown" } {
    return { hourlyUsd: 0, source: "rate-card" };
  }

  async create(ctx: ProviderContext): Promise<ProviderCreateResult> {
    const name = `oc-env-${ctx.env.id}`;
    const volume = `oc-vol-${ctx.env.id}`;
    needOk(await this.docker(["volume", "create", volume]), "Create environment volume");
    const run = await this.docker(this.runArgs(ctx, name, this.image(ctx)));
    if (run.code !== 0) {
      await this.docker(["volume", "rm", volume]).catch(() => undefined);
      throw new EnvError(500, `Could not start the desktop container: ${(run.stderr || run.stdout).trim().slice(0, 400)}`);
    }
    const previewUrl = await this.publishPreview(ctx, name);
    return { externalId: name, persistentVolumeId: volume, previewUrl, endpoint: previewUrl, details: { image: this.image(ctx) } };
  }

  async start(ctx: ProviderContext): Promise<void> {
    needOk(await this.docker(["start", this.name(ctx)]), "Start container");
  }

  async stop(ctx: ProviderContext): Promise<void> {
    await this.docker(["stop", this.name(ctx)]);
  }

  async destroy(ctx: ProviderContext): Promise<void> {
    const name = this.name(ctx);
    await this.docker(["rm", "-f", name]);
    if (ctx.env.persistentVolumeId) await this.docker(["volume", "rm", "-f", ctx.env.persistentVolumeId]);
  }

  async status(ctx: ProviderContext): Promise<{ state: string; detail?: string }> {
    const res = await this.docker(["inspect", "-f", "{{.State.Status}}", this.name(ctx)]);
    if (res.code !== 0) return { state: "missing", detail: (res.stderr || "").trim().slice(0, 200) };
    return { state: res.stdout.trim() || "unknown" };
  }

  async snapshot(ctx: ProviderContext): Promise<{ snapshotId: string }> {
    const snap = `oc-snap-${ctx.env.id.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
    needOk(await this.docker(["commit", this.name(ctx), snap]), "Create container snapshot");
    return { snapshotId: snap };
  }

  async restore(ctx: ProviderContext, snapshotId: string): Promise<ProviderCreateResult> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,120}$/.test(snapshotId)) throw new EnvError(400, "Invalid snapshot id.");
    const name = `oc-env-${ctx.env.id}`;
    await this.docker(["rm", "-f", name]);
    const res = await this.docker(this.runArgs(ctx, name, snapshotId));
    if (res.code !== 0) throw new EnvError(500, `Could not restore the snapshot: ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
    const previewUrl = await this.publishPreview(ctx, name);
    return { externalId: name, endpoint: previewUrl, previewUrl };
  }

  async screenshot(ctx: ProviderContext): Promise<{ dataUrl: string; width: number | null; height: number | null }> {
    const res = await this.docker(["exec", this.name(ctx), "sh", "-lc", "DISPLAY=:1 import -window root png:- | base64"]);
    if (res.code !== 0) {
      throw new EnvError(400, "This desktop image did not return a screenshot. The live desktop is available through the noVNC preview link. Images with ImageMagick and Xvfb work with in-app screenshots.");
    }
    const b64 = res.stdout.replace(/\s+/g, "");
    if (b64.length < 100 || b64.length > 12 * 1024 * 1024) throw new EnvError(500, "The container screenshot was empty or too large.");
    return { dataUrl: `data:image/png;base64,${b64}`, width: null, height: null };
  }

  async input(ctx: ProviderContext, action: EnvironmentInputAction): Promise<void> {
    const script = (() => {
      const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      const x = Math.round(Number(action.x) || 0);
      const y = Math.round(Number(action.y) || 0);
      if (action.type === "click") return `DISPLAY=:1 xdotool mousemove ${x} ${y} click 1`;
      if (action.type === "move") return `DISPLAY=:1 xdotool mousemove ${x} ${y}`;
      if (action.type === "type") return `DISPLAY=:1 xdotool type --delay 20 -- ${sh(String(action.text ?? "").slice(0, 2000))}`;
      if (action.type === "key") return `DISPLAY=:1 xdotool key ${sh(String(action.key ?? "").slice(0, 40))}`;
      if (action.type === "scroll") return `DISPLAY=:1 xdotool click ${Number(action.deltaY ?? 0) > 0 ? 5 : 4}`;
      throw new EnvError(400, "Unknown input action.");
    })();
    const res = await this.docker(["exec", this.name(ctx), "sh", "-lc", script]);
    if (res.code !== 0) throw new EnvError(400, `The desktop image did not accept input (top needs xdotool): ${(res.stderr || res.stdout).trim().slice(0, 200)}`);
  }

  async exec(ctx: ProviderContext, command: string[]): Promise<{ output: string }> {
    if (!Array.isArray(command) || command.length === 0) throw new EnvError(400, "command is required.");
    const res = await this.docker(["exec", this.name(ctx), ...command]);
    return { output: `${res.stdout}${res.stderr}`.trim().slice(0, 20_000) };
  }

  private async containerRoot(ctx: ProviderContext): Promise<string> {
    return String(ctx.env.spec.containerRoot || "/home/ubuntu");
  }

  async fileList(ctx: ProviderContext, rel: string): Promise<ProviderFileEntry[]> {
    const root = await this.containerRoot(ctx);
    const res = await this.docker(["exec", this.name(ctx), "sh", "-lc", `cd ${JSON.stringify(root)} && find . -maxdepth 2 -mindepth 1 -exec ls -ld {} \\; 2>/dev/null | head -200`]);
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const parts = l.split(/\s+/);
        const isDir = l.startsWith("d");
        const path = l.slice(l.lastIndexOf(" ./") + 1).replace(/^\.\//, "");
        return { name: path.split("/").pop() ?? path, path, type: (isDir ? "dir" : "file") as "dir" | "file", size: isDir ? null : Number(parts[4]) || null };
      })
      .filter((e) => e.path);
  }

  async fileRead(ctx: ProviderContext, rel: string): Promise<string> {
    const root = await this.containerRoot(ctx);
    const target = safeJoin(root, rel);
    needOk(await this.docker(["exec", this.name(ctx), "test", "-f", target]), "Read file");
    const res = await this.docker(["exec", this.name(ctx), "cat", target]);
    if (res.code !== 0) throw new EnvError(404, "File not found in the environment.");
    return res.stdout.slice(0, 200_000);
  }

  async fileWrite(ctx: ProviderContext, rel: string, content: string): Promise<void> {
    const bin = await this.binary();
    if (!bin) throw new EnvError(400, "Docker or Podman is not available on this server.");
    const root = await this.containerRoot(ctx);
    const target = safeJoin(root, rel);
    const dir = target.slice(0, target.lastIndexOf("/")) || "/";
    const b64 = Buffer.from(content, "utf8").toString("base64");
    const res = await runProcess(bin, ["exec", "-i", this.name(ctx), "sh", "-lc", `mkdir -p ${JSON.stringify(dir)} && base64 -d > ${JSON.stringify(target)}`], { stdin: b64, timeoutMs: 30_000 });
    if (res.code !== 0) throw new EnvError(500, "Could not write the file into the environment.");
  }

  async fileDelete(ctx: ProviderContext, rel: string): Promise<void> {
    const root = await this.containerRoot(ctx);
    const target = safeJoin(root, rel);
    if (target === root) throw new EnvError(400, "Cannot delete the environment root.");
    const res = await this.docker(["exec", this.name(ctx), "rm", "-rf", target]);
    if (res.code !== 0) throw new EnvError(500, "Could not delete the file in the environment.");
  }

  async metrics(ctx: ProviderContext): Promise<ProviderMetrics> {
    const res = await this.docker(["stats", "--no-stream", "--format", "{{.CPUPerc}}|{{.MemUsage}}", this.name(ctx)]);
    if (res.code !== 0) return { cpuPercent: null, memoryMb: null, diskMb: null };
    const line = res.stdout.trim().split(/\r?\n/)[0] ?? "";
    const [cpuRaw, memRaw] = line.split("|");
    const cpuPercent = Number(String(cpuRaw ?? "").replace("%", "")) || null;
    const memMatch = /([\d.]+)\s*([KMG]i?B)/i.exec(String(memRaw ?? ""));
    let memoryMb: number | null = null;
    if (memMatch) {
      const value = Number(memMatch[1]);
      const unit = memMatch[2].toUpperCase();
      memoryMb = unit.startsWith("G") ? value * 1024 : unit.startsWith("K") ? value / 1024 : value;
    }
    return { cpuPercent, memoryMb, diskMb: null };
  }
}

// ── Own VPS provider (SSH + Docker) ────────────────────────────

class VpsProvider implements EnvironmentProvider {
  kind = "vps";
  label = "Own VPS computer (SSH + Docker)";
  private service: EnvironmentService;

  constructor(service: EnvironmentService) {
    this.service = service;
  }

  capabilities(): EnvCapabilities {
    return { desktop: true, shell: true, screenshot: true, input: true, browser: true, persistentDisk: true, snapshot: true, metrics: true };
  }

  private sshArgs(vps: VpsAccess): string[] {
    return [
      "-i",
      vps.keyPath,
      "-p",
      String(vps.port),
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      `UserKnownHostsFile=${vps.knownHostsPath}`,
      "-o",
      "ConnectTimeout=10",
      "-o",
      "IdentitiesOnly=yes",
      `${vps.sshUser}@${vps.host}`,
    ];
  }

  private async ssh(ctx: ProviderContext, command: string, timeoutMs = 30_000): Promise<ProviderRunResult> {
    const vps = ctx.secrets.vps;
    if (!vps) throw new EnvError(400, "This VPS environment has no SSH host configured.");
    if (!existsSync(vps.keyPath)) throw new EnvError(400, "The SSH key for this VPS host is missing. Add the key again.");
    return runProcess("ssh", [...this.sshArgs(vps), command], { timeoutMs });
  }

  async probe(): Promise<ProviderProbe> {
    const res = await runProcess("ssh", ["-V"], { timeoutMs: 4000 });
    if (res.code !== 0 && !res.stderr.toLowerCase().includes("openssh")) {
      return { available: false, reason: "OpenSSH (ssh) was not found on this server. Install it to use a VPS computer." };
    }
    return { available: true, reason: "SSH is available. Add a VPS host with Docker, then test the connection." };
  }

  costEstimate(): { hourlyUsd: number | null; source: "rate-card" | "unknown" } {
    return { hourlyUsd: null, source: "unknown" };
  }

  private name(ctx: ProviderContext): string {
    return ctx.env.externalId || `oc-env-${ctx.env.id}`;
  }

  private image(ctx: ProviderContext): string {
    return String(ctx.env.spec.image || this.service.getSetting("env.container_image") || "dorowu/ubuntu-desktop-lxde-vnc:latest");
  }

  async create(ctx: ProviderContext): Promise<ProviderCreateResult> {
    const vps = ctx.secrets.vps;
    if (!vps) throw new EnvError(400, "This VPS environment has no SSH host configured.");
    const dockerCheck = await this.ssh(ctx, "docker info --format '{{.ServerVersion}}'");
    if (dockerCheck.code !== 0) throw new EnvError(400, "Docker is not reachable on the VPS host over SSH.");
    const name = `oc-env-${ctx.env.id}`;
    const volume = `oc-vol-${ctx.env.id}`;
    const mem = parseMemoryMb(ctx.env.spec.memoryMb, 2048, 512, 32768);
    const cpus = parseCpus(ctx.env.spec.cpus, 1);
    needOk(await this.ssh(ctx, `docker volume create ${volume}`), "Create VPS environment volume");
    const run = `docker run -d --name ${name} --hostname oc-${ctx.env.id.slice(0, 8)} --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory ${mem}m --cpus ${cpus} --network bridge -p 127.0.0.1::80 -v ${volume}:/home/ubuntu --label opencrew.env=${ctx.env.id} ${this.image(ctx)}`;
    const res = await this.ssh(ctx, run, 60_000);
    if (res.code !== 0) {
      await this.ssh(ctx, `docker volume rm ${volume}`).catch(() => undefined);
      throw new EnvError(500, `Could not start the desktop container on the VPS: ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
    }
    const portRes = await this.ssh(ctx, `docker port ${name} 80/tcp`);
    const line = portRes.stdout.split(/\r?\n/).find((l) => l.includes("127.0.0.1"));
    const port = line?.split(":").pop();
    const previewUrl = port && /^\d+$/.test(port) ? `vps://${vps.host}:${port}` : null;
    return { externalId: name, persistentVolumeId: volume, previewUrl, endpoint: vps.host };
  }

  async start(ctx: ProviderContext): Promise<void> {
    needOk(await this.ssh(ctx, `docker start ${this.name(ctx)}`), "Start container on VPS");
  }

  async stop(ctx: ProviderContext): Promise<void> {
    await this.ssh(ctx, `docker stop ${this.name(ctx)}`);
  }

  async destroy(ctx: ProviderContext): Promise<void> {
    await this.ssh(ctx, `docker rm -f ${this.name(ctx)}`);
    if (ctx.env.persistentVolumeId) await this.ssh(ctx, `docker volume rm -f ${ctx.env.persistentVolumeId}`);
  }

  async status(ctx: ProviderContext): Promise<{ state: string; detail?: string }> {
    const res = await this.ssh(ctx, `docker inspect -f '{{.State.Status}}' ${this.name(ctx)}`);
    if (res.code !== 0) return { state: "missing", detail: (res.stderr || "").trim().slice(0, 200) };
    return { state: res.stdout.trim() || "unknown" };
  }

  async snapshot(ctx: ProviderContext): Promise<{ snapshotId: string }> {
    const snap = `oc-snap-${ctx.env.id.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
    needOk(await this.ssh(ctx, `docker commit ${this.name(ctx)} ${snap}`), "Create VPS snapshot");
    return { snapshotId: snap };
  }

  async restore(ctx: ProviderContext, snapshotId: string): Promise<ProviderCreateResult> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,120}$/.test(snapshotId)) throw new EnvError(400, "Invalid snapshot id.");
    const name = `oc-env-${ctx.env.id}`;
    const mem = parseMemoryMb(ctx.env.spec.memoryMb, 2048, 512, 32768);
    const cpus = parseCpus(ctx.env.spec.cpus, 1);
    const volume = ctx.env.persistentVolumeId || `oc-vol-${ctx.env.id}`;
    await this.ssh(ctx, `docker rm -f ${name}`);
    const run = `docker run -d --name ${name} --hostname oc-${ctx.env.id.slice(0, 8)} --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --pids-limit 512 --memory ${mem}m --cpus ${cpus} --network bridge -p 127.0.0.1::80 -v ${volume}:/home/ubuntu --label opencrew.env=${ctx.env.id} ${snapshotId}`;
    const res = await this.ssh(ctx, run, 60_000);
    if (res.code !== 0) throw new EnvError(500, `Could not restore the snapshot on the VPS: ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
    return { externalId: name };
  }

  async screenshot(ctx: ProviderContext): Promise<{ dataUrl: string; width: number | null; height: number | null }> {
    const res = await this.ssh(ctx, `docker exec ${this.name(ctx)} sh -lc "DISPLAY=:1 import -window root png:- | base64"`, 30_000);
    if (res.code !== 0) throw new EnvError(400, "This VPS desktop image did not return a screenshot.");
    const b64 = res.stdout.replace(/\s+/g, "");
    if (b64.length < 100 || b64.length > 12 * 1024 * 1024) throw new EnvError(500, "The VPS screenshot was empty or too large.");
    return { dataUrl: `data:image/png;base64,${b64}`, width: null, height: null };
  }

  async input(ctx: ProviderContext, action: EnvironmentInputAction): Promise<void> {
    const sh = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    const x = Math.round(Number(action.x) || 0);
    const y = Math.round(Number(action.y) || 0);
    const script =
      action.type === "click" ? `DISPLAY=:1 xdotool mousemove ${x} ${y} click 1` :
      action.type === "move" ? `DISPLAY=:1 xdotool mousemove ${x} ${y}` :
      action.type === "type" ? `DISPLAY=:1 xdotool type --delay 20 -- ${sh(String(action.text ?? "").slice(0, 2000))}` :
      action.type === "key" ? `DISPLAY=:1 xdotool key ${sh(String(action.key ?? "").slice(0, 40))}` :
      action.type === "scroll" ? `DISPLAY=:1 xdotool click ${Number(action.deltaY ?? 0) > 0 ? 5 : 4}` : "";
    if (!script) throw new EnvError(400, "Unknown input action.");
    const res = await this.ssh(ctx, `docker exec ${this.name(ctx)} sh -lc ${sh(script)}`);
    if (res.code !== 0) throw new EnvError(400, "The desktop image on the VPS did not accept input.");
  }

  async exec(ctx: ProviderContext, command: string[]): Promise<{ output: string }> {
    if (!Array.isArray(command) || command.length === 0) throw new EnvError(400, "command is required.");
    const res = await this.ssh(ctx, `docker exec ${this.name(ctx)} ${command.map((c) => `'${String(c).replace(/'/g, "'\\''")}'`).join(" ")}`);
    return { output: `${res.stdout}${res.stderr}`.trim().slice(0, 20_000) };
  }

  async fileList(ctx: ProviderContext, rel: string): Promise<ProviderFileEntry[]> {
    const res = await this.ssh(ctx, `docker exec ${this.name(ctx)} sh -lc 'cd /home/ubuntu && find . -maxdepth 2 -mindepth 1 | head -200'`);
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^\.\//, ""))
      .filter(Boolean)
      .map((p) => ({ name: p.split("/").pop() ?? p, path: p, type: "file" as const, size: null }));
  }

  async fileRead(ctx: ProviderContext, rel: string): Promise<string> {
    const target = safeJoin("/home/ubuntu", rel);
    const res = await this.ssh(ctx, `docker exec ${this.name(ctx)} cat '${target.replace(/'/g, "'\\''")}'`);
    if (res.code !== 0) throw new EnvError(404, "File not found in the VPS environment.");
    return res.stdout.slice(0, 200_000);
  }

  async fileWrite(ctx: ProviderContext, rel: string, content: string): Promise<void> {
    const target = safeJoin("/home/ubuntu", rel);
    const b64 = Buffer.from(content, "utf8").toString("base64");
    const res = await runProcess("ssh", [...this.sshArgs(ctx.secrets.vps!), `docker exec -i ${this.name(ctx)} sh -lc "mkdir -p '${target.slice(0, target.lastIndexOf("/"))}' && base64 -d > '${target.replace(/'/g, "'\\''")}'"`], { stdin: b64, timeoutMs: 30_000 });
    if (res.code !== 0) throw new EnvError(500, "Could not write the file into the VPS environment.");
  }

  async fileDelete(ctx: ProviderContext, rel: string): Promise<void> {
    const target = safeJoin("/home/ubuntu", rel);
    if (target === "/home/ubuntu") throw new EnvError(400, "Cannot delete the environment root.");
    const res = await this.ssh(ctx, `docker exec ${this.name(ctx)} rm -rf '${target.replace(/'/g, "'\\''")}'`);
    if (res.code !== 0) throw new EnvError(500, "Could not delete the file in the VPS environment.");
  }

  async metrics(ctx: ProviderContext): Promise<ProviderMetrics> {
    const res = await this.ssh(ctx, `docker stats --no-stream --format '{{.CPUPerc}}|{{.MemUsage}}' ${this.name(ctx)}`);
    if (res.code !== 0) return { cpuPercent: null, memoryMb: null, diskMb: null };
    const [cpuRaw, memRaw] = (res.stdout.trim().split(/\r?\n/)[0] ?? "").split("|");
    const memMatch = /([\d.]+)\s*([KMG]i?B)/i.exec(memRaw ?? "");
    return {
      cpuPercent: Number(String(cpuRaw ?? "").replace("%", "")) || null,
      memoryMb: memMatch ? (memMatch[2].toUpperCase().startsWith("G") ? Number(memMatch[1]) * 1024 : memMatch[2].toUpperCase().startsWith("K") ? Number(memMatch[1]) / 1024 : Number(memMatch[1])) : null,
      diskMb: null,
    };
  }
}

// ── Hosted cloud computer provider (Hetzner Cloud API) ─────────

const HETZNER_HOURLY_USD: Record<string, number> = {
  cx22: 0.0065,
  cx32: 0.013,
  cx42: 0.026,
  cpx11: 0.007,
  cpx21: 0.015,
  cpx31: 0.03,
  cax11: 0.0045,
  cax21: 0.009,
};

class CloudProvider implements EnvironmentProvider {
  kind = "cloud";
  label = "Hosted cloud computer (Hetzner Cloud)";
  private service: EnvironmentService;

  constructor(service: EnvironmentService) {
    this.service = service;
  }

  capabilities(): EnvCapabilities {
    return { desktop: false, shell: false, screenshot: false, input: false, browser: false, persistentDisk: true, snapshot: true, metrics: false };
  }

  private baseUrl(): string {
    return (this.service.getSetting("env.cloud_base_url") ?? "").trim().replace(/\/+$/, "") || "https://api.hetzner.cloud/v1";
  }

  costEstimate(spec: Record<string, any>): { hourlyUsd: number | null; source: "rate-card" | "unknown" } {
    const type = String(spec.serverType || "cx22");
    const rate = HETZNER_HOURLY_USD[type];
    return rate !== undefined ? { hourlyUsd: rate, source: "rate-card" } : { hourlyUsd: null, source: "unknown" };
  }

  async probe(): Promise<ProviderProbe> {
    const token = this.service.vault.getSecret("env:cloud:hetzner");
    if (!token) return { available: false, reason: "Add a Hetzner Cloud API token in computer settings to create hosted cloud computers." };
    const base = this.baseUrl();
    if (!/^https?:\/\//i.test(base)) return { available: false, reason: "The cloud API base URL is not valid." };
    try {
      const res = await fetch(`${base}/servers?per_page=1`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return { available: false, reason: `The cloud provider rejected the API token (HTTP ${res.status}).` };
      return { available: true, reason: "Hetzner Cloud API is reachable with the saved token.", details: { baseUrl: base } };
    } catch (err) {
      return { available: false, reason: `Could not reach the cloud provider API: ${err instanceof Error ? err.message : "network error"}` };
    }
  }

  private async api(ctx: ProviderContext, method: string, path: string, body?: unknown): Promise<any> {
    const token = ctx.secrets.cloudToken;
    if (!token) throw new EnvError(400, "Add a Hetzner Cloud API token in computer settings first.");
    const base = this.baseUrl();
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new EnvError(502, `Cloud provider request failed: ${err instanceof Error ? err.message : "network error"}`);
    }
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const message = data?.error?.message ? String(data.error.message) : `HTTP ${res.status}`;
      throw new EnvError(res.status === 401 || res.status === 403 ? 400 : 502, `Cloud provider error: ${message}`);
    }
    return data ?? {};
  }

  private serverId(ctx: ProviderContext): string {
    if (!ctx.env.externalId || !/^\d+$/.test(ctx.env.externalId)) throw new EnvError(400, "This cloud environment has no server yet.");
    return ctx.env.externalId;
  }

  async create(ctx: ProviderContext): Promise<ProviderCreateResult> {
    const spec = ctx.env.spec;
    const body = {
      name: `oc-${ctx.env.id.slice(0, 12)}`,
      server_type: String(spec.serverType || "cx22"),
      image: String(spec.image || "ubuntu-24.04"),
      location: String(spec.location || "helsinki"),
      start_after_create: true,
      labels: { opencrew_env: ctx.env.id },
    };
    const created = await this.api(ctx, "POST", "/servers", body);
    const id = created?.server?.id;
    if (id === undefined || id === null) throw new EnvError(502, "The cloud provider did not return a server id.");
    let status = String(created?.server?.status ?? "initializing");
    let ipv4 = created?.server?.public_net?.ipv4?.ip ?? null;
    const started = Date.now();
    while (status !== "running" && Date.now() - started < 90_000) {
      await new Promise((r) => setTimeout(r, 1500));
      const info = await this.api(ctx, "GET", `/servers/${id}`);
      status = String(info?.server?.status ?? status);
      ipv4 = info?.server?.public_net?.ipv4?.ip ?? ipv4;
    }
    return {
      externalId: String(id),
      endpoint: ipv4 ? `ssh://${ipv4}` : null,
      details: { serverType: body.server_type, location: body.location, image: body.image, status, ipv4 },
    };
  }

  async start(ctx: ProviderContext): Promise<void> {
    await this.api(ctx, "POST", `/servers/${this.serverId(ctx)}/actions/poweron`);
  }

  async stop(ctx: ProviderContext): Promise<void> {
    await this.api(ctx, "POST", `/servers/${this.serverId(ctx)}/actions/shutdown`);
  }

  async destroy(ctx: ProviderContext): Promise<void> {
    await this.api(ctx, "DELETE", `/servers/${this.serverId(ctx)}`);
  }

  async status(ctx: ProviderContext): Promise<{ state: string; detail?: string }> {
    const info = await this.api(ctx, "GET", `/servers/${this.serverId(ctx)}`);
    const s = info?.server;
    return { state: String(s?.status ?? "unknown"), detail: s?.public_net?.ipv4?.ip ? `IP ${s.public_net.ipv4.ip}` : undefined };
  }

  async snapshot(ctx: ProviderContext): Promise<{ snapshotId: string }> {
    const info = await this.api(ctx, "POST", `/servers/${this.serverId(ctx)}/actions/create_image`, {
      description: `OpenCrew snapshot ${ctx.env.id}`,
      type: "snapshot",
      labels: { opencrew_env: ctx.env.id },
    });
    const id = info?.image?.id;
    if (id === undefined || id === null) throw new EnvError(502, "The cloud provider did not return a snapshot id.");
    return { snapshotId: String(id) };
  }

  async restore(ctx: ProviderContext, snapshotId: string): Promise<ProviderCreateResult> {
    if (!/^\d+$/.test(snapshotId)) throw new EnvError(400, "Invalid snapshot id.");
    await this.api(ctx, "POST", `/servers/${this.serverId(ctx)}/actions/rebuild`, { image: Number(snapshotId) });
    return {};
  }

  async screenshot(ctx: ProviderContext): Promise<{ dataUrl: string; width: number | null; height: number | null }> {
    void ctx;
    throw new EnvError(400, "A hosted cloud server has no desktop session by default. Install a desktop or container on the server, or use a local VM desktop for in-app preview.");
  }

  async input(ctx: ProviderContext): Promise<void> {
    void ctx;
    throw new EnvError(400, "A hosted cloud server has no desktop session by default, so input is not available.");
  }

  async exec(ctx: ProviderContext): Promise<{ output: string }> {
    void ctx;
    throw new EnvError(400, "Direct shell access to cloud servers is not enabled in this adapter.");
  }

  async fileList(): Promise<ProviderFileEntry[]> {
    return [];
  }

  async fileRead(): Promise<string> {
    throw new EnvError(400, "File access to cloud servers is not enabled in this adapter.");
  }

  async fileWrite(): Promise<void> {
    throw new EnvError(400, "File access to cloud servers is not enabled in this adapter.");
  }

  async fileDelete(): Promise<void> {
    throw new EnvError(400, "File access to cloud servers is not enabled in this adapter.");
  }

  async metrics(): Promise<ProviderMetrics> {
    return { cpuPercent: null, memoryMb: null, diskMb: null, extra: { note: "The provider metrics endpoint is not polled by this adapter." } };
  }
}

// ── Service ────────────────────────────────────────────────────

const FREE_KINDS = new Set(["local", "container"]);
const DEFAULT_QUOTA: EnvironmentQuota = {
  scope: "workspace",
  scopeId: "",
  maxEnvironments: 10,
  maxCpu: null,
  maxMemoryMb: null,
  maxDiskMb: null,
  maxBrowserSessions: 2,
  monthlyBudgetUsd: null,
  idleStopMinutes: 30,
  ttlHours: null,
};

export interface EnvironmentServiceOptions {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  dataDir: string;
  vault: import("./vault.ts").Vault;
  artifacts?: ArtifactService;
  logger: Logger;
  browser: BrowserService;
}

export class EnvironmentService {
  db: DatabaseSync;
  store: Store;
  events: EventHub;
  dataDir: string;
  vault: import("./vault.ts").Vault;
  artifacts: ArtifactService | undefined;
  logger: Logger;
  browser: BrowserService;
  private providers = new Map<string, EnvironmentProvider>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: EnvironmentServiceOptions) {
    this.db = opts.db;
    this.store = opts.store;
    this.events = opts.events;
    this.dataDir = opts.dataDir;
    this.vault = opts.vault;
    this.artifacts = opts.artifacts;
    this.logger = opts.logger;
    this.browser = opts.browser;
    mkdirSync(join(this.dataDir, "environments"), { recursive: true });
    mkdirSync(join(this.dataDir, "environments", "ssh"), { recursive: true });
    this.registerProvider(new LocalProvider(this));
    this.registerProvider(new ContainerProvider(this));
    this.registerProvider(new CloudProvider(this));
    this.registerProvider(new VpsProvider(this));
  }

  registerProvider(provider: EnvironmentProvider): void {
    this.providers.set(provider.kind, provider);
  }

  getProvider(kind: string): EnvironmentProvider {
    const p = this.providers.get(kind);
    if (!p) throw new EnvError(400, `Unknown environment type “${kind}”.`);
    return p;
  }

  getSetting(key: string): string | null {
    return this.store.getSetting(key);
  }

  localEnabled(): boolean {
    return this.store.getSetting("env.local_enabled") === "1";
  }

  // ── Settings ────────────────────────────────────────────────

  settings(): EnvironmentSettingsView {
    return {
      localEnabled: this.localEnabled(),
      allowLocalUrls: this.store.getSetting("env.allow_local_urls") === "1",
      dockerBin: this.store.getSetting("env.docker_bin") ?? "",
      containerImage: this.store.getSetting("env.container_image") ?? "dorowu/ubuntu-desktop-lxde-vnc:latest",
      cloudProvider: this.store.getSetting("env.cloud_provider") ?? "hetzner",
      cloudTokenConfigured: Boolean(this.vault.getSecret("env:cloud:hetzner")),
      hostedBrowserTokenConfigured: Boolean(this.vault.getSecret("env:browser:hosted")),
      hostedBrowserUrl: this.store.getSetting("env.hosted_browser_url") ?? "wss://production-sfo.browserless.io",
      browserExecutable: this.store.getSetting("env.browser_executable") ?? "",
    };
  }

  updateSettings(input: Record<string, unknown>): EnvironmentSettingsView {
    const bool = (key: string, v: unknown) => {
      if (v === undefined) return;
      this.store.setSetting(key, v === true || v === "1" || v === "true" ? "1" : "0");
    };
    bool("env.local_enabled", input.localEnabled);
    bool("env.allow_local_urls", input.allowLocalUrls);
    if (input.dockerBin !== undefined) this.store.setSetting("env.docker_bin", String(input.dockerBin).trim().slice(0, 300));
    if (input.containerImage !== undefined) {
      const image = String(input.containerImage).trim();
      if (image && !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/.test(image)) throw new EnvError(400, "Use a valid container image name.");
      this.store.setSetting("env.container_image", image || "dorowu/ubuntu-desktop-lxde-vnc:latest");
    }
    if (input.cloudProvider !== undefined) {
      const p = String(input.cloudProvider).trim().toLowerCase();
      if (p !== "hetzner") throw new EnvError(400, "Hetzner Cloud is the only hosted cloud provider adapter in this version.");
      this.store.setSetting("env.cloud_provider", p);
    }
    if (typeof input.cloudToken === "string" && input.cloudToken.trim()) {
      if (input.cloudToken.trim().length > 500) throw new EnvError(400, "That token is too long.");
      this.vault.setSecret("env:cloud:hetzner", input.cloudToken.trim());
    }
    if (input.clearCloudToken === true) this.vault.deleteSecret("env:cloud:hetzner");
    if (typeof input.hostedBrowserToken === "string" && input.hostedBrowserToken.trim()) {
      if (input.hostedBrowserToken.trim().length > 500) throw new EnvError(400, "That token is too long.");
      this.vault.setSecret("env:browser:hosted", input.hostedBrowserToken.trim());
    }
    if (input.clearHostedBrowserToken === true) this.vault.deleteSecret("env:browser:hosted");
    if (input.hostedBrowserUrl !== undefined) {
      const url = String(input.hostedBrowserUrl).trim();
      if (url && !/^wss?:\/\/[^\s]+$/i.test(url)) throw new EnvError(400, "The hosted browser URL must start with ws:// or wss://.");
      this.store.setSetting("env.hosted_browser_url", url || "wss://production-sfo.browserless.io");
    }
    if (input.browserExecutable !== undefined) {
      const p = String(input.browserExecutable).trim();
      if (p && (!/^[a-zA-Z]:[\\/]/.test(p) && !p.startsWith("/"))) throw new EnvError(400, "Use a full path to the browser executable.");
      this.store.setSetting("env.browser_executable", p);
    }
    if (input.cloudBaseUrl !== undefined) {
      const url = String(input.cloudBaseUrl).trim();
      if (url && !/^https?:\/\//i.test(url)) throw new EnvError(400, "The cloud API URL must start with http:// or https://.");
      this.store.setSetting("env.cloud_base_url", url);
    }
    this.audit("env.settings_updated", "Computer settings updated.");
    this.events.publish("environments.updated", { settings: true });
    return this.settings();
  }

  async providerStatuses(): Promise<EnvironmentProviderStatus[]> {
    const out: EnvironmentProviderStatus[] = [];
    for (const provider of this.providers.values()) {
      let probe = { available: false, reason: "Not checked." };
      try {
        probe = await provider.probe();
      } catch (err) {
        probe = { available: false, reason: err instanceof Error ? err.message : "Probe failed." };
      }
      out.push({
        kind: provider.kind,
        label: provider.label,
        available: probe.available,
        reason: probe.reason,
        requiresOptIn: provider.kind === "local",
        capabilities: provider.capabilities(),
        details: (probe as ProviderProbe).details ?? {},
      });
    }
    return out;
  }

  // ── Row mapping ─────────────────────────────────────────────

  private rowToInfo(row: Row): EnvironmentInfo {
    let spec: Record<string, unknown> = {};
    let idlePolicy: { idleStopMinutes?: number | null; ttlHours?: number | null } = {};
    let lock = null;
    try {
      spec = JSON.parse(row.spec || "{}");
    } catch {
      spec = {};
    }
    try {
      idlePolicy = JSON.parse(row.idle_policy || "{}");
    } catch {
      idlePolicy = {};
    }
    if (row.control_lock) {
      try {
        lock = JSON.parse(row.control_lock);
      } catch {
        lock = null;
      }
    }
    let hourly: number | null = null;
    try {
      const provider = this.providers.get(row.kind);
      hourly = provider ? provider.costEstimate(spec).hourlyUsd : null;
    } catch {
      hourly = null;
    }
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      botId: row.bot_id ?? null,
      projectId: row.project_id ?? null,
      status: row.status,
      spec,
      externalId: row.external_id ?? null,
      endpoint: row.endpoint ?? null,
      previewUrl: row.preview_url ?? null,
      workspaceDir: row.workspace_dir,
      persistentVolumeId: row.persistent_volume_id ?? null,
      browserProfileId: row.browser_profile_id ?? null,
      error: row.error ?? "",
      paused: Boolean(row.paused),
      controlLock: lock,
      idlePolicy,
      expiresAt: row.expires_at ?? null,
      lastActivityAt: row.last_activity_at ?? null,
      lastHeartbeatAt: row.last_heartbeat_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      costEstimateUsdPerHour: hourly,
    };
  }

  private getRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM environments WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new EnvError(404, "Environment not found.");
    return row;
  }

  get(id: string): EnvironmentInfo {
    return this.rowToInfo(this.getRow(id));
  }

  list(filter: { botId?: string; kind?: string; status?: string } = {}): EnvironmentInfo[] {
    const where: string[] = [];
    const args: any[] = [];
    if (filter.botId) {
      where.push(`(e.bot_id = ? OR e.id IN (SELECT environment_id FROM environment_bindings WHERE bot_id = ?))`);
      args.push(filter.botId, filter.botId);
    }
    if (filter.kind) {
      where.push(`e.kind = ?`);
      args.push(filter.kind);
    }
    if (filter.status) {
      where.push(`e.status = ?`);
      args.push(filter.status);
    }
    const rows = this.db
      .prepare(`SELECT e.* FROM environments e ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY e.created_at DESC`)
      .all(...args) as Row[];
    return rows.map((r) => this.rowToInfo(r));
  }

  detail(id: string): EnvironmentDetail {
    const environment = this.get(id);
    const snapshots = (this.db.prepare(`SELECT * FROM environment_snapshots WHERE environment_id = ? ORDER BY created_at DESC LIMIT 50`).all(id) as Row[]).map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      providerSnapshotId: r.provider_snapshot_id,
      label: r.label,
      createdAt: r.created_at,
    })) satisfies EnvironmentSnapshot[];
    const operations = (this.db.prepare(`SELECT * FROM environment_operations WHERE environment_id = ? ORDER BY started_at DESC LIMIT 50`).all(id) as Row[]).map((r) => ({
      id: r.id,
      environmentId: r.environment_id,
      action: r.action,
      status: r.status,
      detail: r.detail,
      startedAt: r.started_at,
      finishedAt: r.finished_at ?? null,
    })) satisfies EnvironmentOperation[];
    const events = (this.db.prepare(`SELECT * FROM environment_events WHERE environment_id = ? ORDER BY created_at DESC LIMIT 100`).all(id) as Row[]).map((r) => {
      let data: Record<string, unknown> = {};
      try {
        data = JSON.parse(r.data || "{}");
      } catch {
        data = {};
      }
      return { id: r.id, environmentId: r.environment_id, type: r.type, data, createdAt: r.created_at };
    });
    const metrics = (this.db.prepare(`SELECT * FROM environment_metrics WHERE environment_id = ? ORDER BY created_at DESC LIMIT 50`).all(id) as Row[]).map((r) => {
      let extra: Record<string, unknown> = {};
      try {
        extra = JSON.parse(r.extra || "{}");
      } catch {
        extra = {};
      }
      return { id: r.id, environmentId: r.environment_id, cpuPercent: r.cpu_percent ?? null, memoryMb: r.memory_mb ?? null, diskMb: r.disk_mb ?? null, extra, createdAt: r.created_at };
    });
    return { environment, snapshots, operations, events, metrics };
  }

  private audit(type: string, summary: string, data: Record<string, unknown> = {}): void {
    try {
      this.db
        .prepare(`INSERT INTO audit_events (id, type, actor, summary, data, created_at) VALUES (?, ?, 'owner', ?, ?, ?)`)
        .run(randomUUID(), type, summary, JSON.stringify(data), Date.now());
    } catch {
      // audit must not break the action
    }
  }

  private envEvent(environmentId: string, type: string, data: Record<string, unknown> = {}): void {
    const now = Date.now();
    this.db.prepare(`INSERT INTO environment_events (id, environment_id, type, data, created_at) VALUES (?, ?, ?, ?, ?)`).run(randomUUID(), environmentId, type, JSON.stringify(data), now);
  }

  private async runOperation<T>(envId: string, action: string, fn: () => Promise<T>): Promise<T> {
    const opId = randomUUID();
    const started = Date.now();
    this.db.prepare(`INSERT INTO environment_operations (id, environment_id, action, status, detail, started_at, finished_at) VALUES (?, ?, ?, 'running', '', ?, NULL)`).run(opId, envId, action, started);
    try {
      const result = await fn();
      this.db.prepare(`UPDATE environment_operations SET status = 'done', finished_at = ? WHERE id = ?`).run(Date.now(), opId);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.db.prepare(`UPDATE environment_operations SET status = 'failed', detail = ?, finished_at = ? WHERE id = ?`).run(message.slice(0, 500), Date.now(), opId);
      throw err;
    }
  }

  private providerContext(row: Row): ProviderContext {
    let spec: Record<string, any> = {};
    try {
      spec = JSON.parse(row.spec || "{}");
    } catch {
      spec = {};
    }
    const secrets: ProviderContext["secrets"] = {};
    if (row.kind === "cloud") {
      const token = this.vault.getSecret("env:cloud:hetzner");
      if (token) secrets.cloudToken = token;
    }
    if (row.kind === "vps" && spec.vpsHostId) {
      const host = this.db.prepare(`SELECT * FROM vps_hosts WHERE id = ?`).get(String(spec.vpsHostId)) as Row | undefined;
      if (host) {
        const keyPath = join(this.dataDir, "environments", "ssh", `key-${host.id}`);
        secrets.vps = { host: host.host, port: host.port, sshUser: host.ssh_user, keyPath, knownHostsPath: host.known_hosts_path || join(this.dataDir, "environments", "ssh", "known_hosts") };
      }
    }
    return {
      env: {
        id: row.id,
        name: row.name,
        spec,
        externalId: row.external_id ?? null,
        endpoint: row.endpoint ?? null,
        previewUrl: row.preview_url ?? null,
        workspaceDir: row.workspace_dir,
        persistentVolumeId: row.persistent_volume_id ?? null,
      },
      dataDir: this.dataDir,
      secrets,
    };
  }

  private touch(id: string): void {
    const now = Date.now();
    this.db.prepare(`UPDATE environments SET last_activity_at = ?, updated_at = ? WHERE id = ?`).run(now, now, id);
  }

  private setStatus(id: string, status: string, patch: Record<string, unknown> = {}): void {
    const sets = ["status = ?", "updated_at = ?"];
    const vals: any[] = [status, Date.now()];
    for (const [k, v] of Object.entries(patch)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    vals.push(id);
    this.db.prepare(`UPDATE environments SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
    this.events.publish("environments.updated", { environmentId: id, status });
  }

  // ── Quotas and cost ─────────────────────────────────────────

  listQuotas(): EnvironmentQuota[] {
    const rows = this.db.prepare(`SELECT * FROM environment_quotas ORDER BY scope, scope_id`).all() as Row[];
    return rows.map((r) => this.rowToQuota(r));
  }

  private rowToQuota(r: Row): EnvironmentQuota {
    return {
      id: r.id,
      scope: r.scope,
      scopeId: r.scope_id,
      maxEnvironments: r.max_environments ?? null,
      maxCpu: r.max_cpu ?? null,
      maxMemoryMb: r.max_memory_mb ?? null,
      maxDiskMb: r.max_disk_mb ?? null,
      maxBrowserSessions: r.max_browser_sessions ?? null,
      monthlyBudgetUsd: r.monthly_budget_usd ?? null,
      idleStopMinutes: r.idle_stop_minutes ?? 30,
      ttlHours: r.ttl_hours ?? null,
      updatedAt: r.updated_at,
    };
  }

  getQuota(scope: "workspace" | "bot" = "workspace", scopeId = ""): EnvironmentQuota {
    const row = this.db.prepare(`SELECT * FROM environment_quotas WHERE scope = ? AND scope_id = ?`).get(scope, scopeId) as Row | undefined;
    if (row) return this.rowToQuota(row);
    if (scope === "workspace") return { ...DEFAULT_QUOTA };
    return { ...DEFAULT_QUOTA, scope: "bot", scopeId, maxEnvironments: null, maxBrowserSessions: null, idleStopMinutes: 0 };
  }

  private quotaForBot(botId: string | null): EnvironmentQuota {
    const bot = botId ? this.getQuota("bot", botId) : null;
    const ws = this.getQuota("workspace", "");
    if (!bot) return ws;
    return {
      ...ws,
      maxEnvironments: bot.maxEnvironments ?? ws.maxEnvironments,
      maxCpu: bot.maxCpu ?? ws.maxCpu,
      maxMemoryMb: bot.maxMemoryMb ?? ws.maxMemoryMb,
      maxDiskMb: bot.maxDiskMb ?? ws.maxDiskMb,
      maxBrowserSessions: bot.maxBrowserSessions ?? ws.maxBrowserSessions,
      monthlyBudgetUsd: bot.monthlyBudgetUsd ?? ws.monthlyBudgetUsd,
      idleStopMinutes: bot.idleStopMinutes || ws.idleStopMinutes,
      ttlHours: bot.ttlHours ?? ws.ttlHours,
    };
  }

  setQuota(input: Partial<EnvironmentQuota>): EnvironmentQuota {
    const scope: "workspace" | "bot" = input.scope === "bot" ? "bot" : "workspace";
    const scopeId = scope === "bot" ? String(input.scopeId ?? "").trim() : "";
    if (scope === "bot") this.store.getBot(scopeId);
    const clean = (v: unknown, label: string, min: number, max: number, allowNull = true): number | null => {
      if (v === null || v === undefined || v === "") return allowNull ? null : min;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min || n > max) throw new EnvError(400, `${label} must be a number from ${min} to ${max}.`);
      return scope === "workspace" ? Math.round(n * 100) / 100 : Math.round(n * 100) / 100;
    };
    const existing = this.getQuota(scope, scopeId);
    const next: EnvironmentQuota = {
      scope,
      scopeId,
      maxEnvironments: input.maxEnvironments !== undefined ? clean(input.maxEnvironments, "Max environments", 0, 1000) : existing.maxEnvironments,
      maxCpu: input.maxCpu !== undefined ? clean(input.maxCpu, "Max CPU", 0, 4096) : existing.maxCpu,
      maxMemoryMb: input.maxMemoryMb !== undefined ? clean(input.maxMemoryMb, "Max memory", 0, 10_000_000) : existing.maxMemoryMb,
      maxDiskMb: input.maxDiskMb !== undefined ? clean(input.maxDiskMb, "Max disk", 0, 100_000_000) : existing.maxDiskMb,
      maxBrowserSessions: input.maxBrowserSessions !== undefined ? clean(input.maxBrowserSessions, "Max browser sessions", 0, 500) : existing.maxBrowserSessions,
      monthlyBudgetUsd: input.monthlyBudgetUsd !== undefined ? clean(input.monthlyBudgetUsd, "Monthly budget", 0, 1_000_000) : existing.monthlyBudgetUsd,
      idleStopMinutes: input.idleStopMinutes !== undefined ? Number(clean(input.idleStopMinutes, "Idle stop minutes", 0, 10_080, false)) : existing.idleStopMinutes,
      ttlHours: input.ttlHours !== undefined ? clean(input.ttlHours, "TTL hours", 0, 100_000) : existing.ttlHours,
      updatedAt: Date.now(),
    };
    const id = existing.id ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO environment_quotas (id, scope, scope_id, max_environments, max_cpu, max_memory_mb, max_disk_mb, max_browser_sessions, monthly_budget_usd, idle_stop_minutes, ttl_hours, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, scope_id) DO UPDATE SET max_environments = excluded.max_environments, max_cpu = excluded.max_cpu,
           max_memory_mb = excluded.max_memory_mb, max_disk_mb = excluded.max_disk_mb, max_browser_sessions = excluded.max_browser_sessions,
           monthly_budget_usd = excluded.monthly_budget_usd, idle_stop_minutes = excluded.idle_stop_minutes, ttl_hours = excluded.ttl_hours, updated_at = excluded.updated_at`,
      )
      .run(id, scope, scopeId, next.maxEnvironments, next.maxCpu, next.maxMemoryMb, next.maxDiskMb, next.maxBrowserSessions, next.monthlyBudgetUsd, next.idleStopMinutes, next.ttlHours, next.updatedAt ?? Date.now());
    this.audit("env.quota_updated", `Environment quota updated (${scope}${scopeId ? `:${scopeId}` : ""}).`, { scope, scopeId, next });
    this.events.publish("environments.updated", { quota: true });
    return this.getQuota(scope, scopeId);
  }

  private monthStart(now = Date.now()): number {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  }

  private monthCostUsd(now = Date.now()): { usedUsd: number; unknownRows: number } {
    const rows = this.db.prepare(`SELECT estimated_usd FROM environment_costs WHERE created_at >= ?`).all(this.monthStart(now)) as Row[];
    let used = 0;
    let unknown = 0;
    for (const r of rows) {
      if (r.estimated_usd === null || r.estimated_usd === undefined) unknown += 1;
      else used += Number(r.estimated_usd);
    }
    return { usedUsd: Math.round(used * 1e6) / 1e6, unknownRows: unknown };
  }

  costSummary(): EnvironmentCostSummary {
    const now = Date.now();
    const monthStart = this.monthStart(now);
    const rows = (this.db.prepare(`SELECT * FROM environment_costs WHERE created_at >= ? ORDER BY created_at DESC LIMIT 500`).all(monthStart) as Row[]).map(
      (r) => ({ id: r.id, environmentId: r.environment_id, provider: r.provider, periodStart: r.period_start, periodEnd: r.period_end, estimatedUsd: r.estimated_usd ?? null, currency: r.currency, source: r.source, createdAt: r.created_at }) satisfies import("../shared/types.ts").EnvironmentCostRow,
    );
    const byEnv = new Map<string, { usd: number; unknown: boolean }>();
    for (const r of rows) {
      const cur = byEnv.get(r.environmentId) ?? { usd: 0, unknown: false };
      if (r.estimatedUsd === null) cur.unknown = true;
      else cur.usd += r.estimatedUsd;
      byEnv.set(r.environmentId, cur);
    }
    const envRows = this.db.prepare(`SELECT id, name FROM environments`).all() as Row[];
    const nameById = new Map(envRows.map((e) => [String(e.id), String(e.name)]));
    const byEnvironment = [...byEnv.entries()].map(([environmentId, v]) => ({
      environmentId,
      name: nameById.get(environmentId) ?? "(deleted environment)",
      usd: Math.round(v.usd * 1e6) / 1e6,
      unknown: v.unknown,
    }));
    const quota = this.getQuota("workspace", "");
    const totals = this.monthCostUsd(now);
    const budget = {
      monthlyBudgetUsd: quota.monthlyBudgetUsd,
      usedUsd: totals.usedUsd,
      blocked: quota.monthlyBudgetUsd !== null && totals.usedUsd >= quota.monthlyBudgetUsd,
    };
    return { monthStart, monthUsd: totals.usedUsd, unknownRows: totals.unknownRows, rows, byEnvironment, budget };
  }

  private recordCost(row: Row, startedAt: number, endedAt: number): void {
    if (endedAt <= startedAt) return;
    const provider = this.providers.get(row.kind);
    if (!provider) return;
    let spec: Record<string, any> = {};
    try {
      spec = JSON.parse(row.spec || "{}");
    } catch {
      spec = {};
    }
    const est = provider.costEstimate(spec);
    if (est.source === "rate-card" && est.hourlyUsd === 0) return;
    const hours = (endedAt - startedAt) / 3_600_000;
    if (hours <= 0.0001) return;
    const usd = est.hourlyUsd === null ? null : Math.round(est.hourlyUsd * hours * 1e6) / 1e6;
    this.db
      .prepare(`INSERT INTO environment_costs (id, environment_id, provider, period_start, period_end, estimated_usd, currency, source, created_at) VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, ?)`)
      .run(randomUUID(), row.id, row.kind, startedAt, endedAt, usd, usd === null ? "unknown" : est.source, Date.now());
  }

  private lastBilledAt(row: Row): number {
    const last = this.db.prepare(`SELECT MAX(period_end) AS m FROM environment_costs WHERE environment_id = ?`).get(row.id) as { m: number | null } | undefined;
    return Math.max(last?.m ?? 0, row.created_at ?? 0) || Date.now();
  }

  private checkQuotaForCreate(kind: string, botId: string | null, spec: Record<string, any>, estimatedHourly: number | null): void {
    const quota = this.quotaForBot(botId);
    const rows = this.db.prepare(`SELECT * FROM environments WHERE status != 'destroyed'`).all() as Row[];
    if (quota.maxEnvironments !== null && rows.length >= quota.maxEnvironments) {
      throw new EnvError(409, `The environment quota is reached (${quota.maxEnvironments} environments). Delete an environment or raise the quota.`, "quota");
    }
    const mem = parseMemoryMb(spec.memoryMb, 0, 0, 1_000_000);
    if (quota.maxMemoryMb !== null) {
      const used = rows.reduce((n, r) => {
        try {
          return n + (Number(JSON.parse(r.spec || "{}").memoryMb) || 0);
        } catch {
          return n;
        }
      }, 0);
      if (used + mem > quota.maxMemoryMb) throw new EnvError(409, `The memory quota is reached (${quota.maxMemoryMb} MB).`, "quota");
    }
    const cpus = Number(spec.cpus) || 0;
    if (quota.maxCpu !== null) {
      const used = rows.reduce((n, r) => {
        try {
          return n + (Number(JSON.parse(r.spec || "{}").cpus) || 0);
        } catch {
          return n;
        }
      }, 0);
      if (used + cpus > quota.maxCpu) throw new EnvError(409, `The CPU quota is reached (${quota.maxCpu} CPUs).`, "quota");
    }
    const paid = !FREE_KINDS.has(kind) && (estimatedHourly === null || estimatedHourly > 0);
    if (paid && quota.monthlyBudgetUsd !== null) {
      const costs = this.monthCostUsd();
      if (costs.usedUsd >= quota.monthlyBudgetUsd) {
        throw new EnvError(402, `The monthly computer budget is reached ($${quota.monthlyBudgetUsd.toFixed(2)}). Delete paid environments or raise the budget before creating a new paid one.`, "budget");
      }
      if (estimatedHourly !== null && costs.usedUsd + estimatedHourly * 24 > quota.monthlyBudgetUsd) {
        throw new EnvError(402, `Creating this paid environment would pass the monthly computer budget ($${quota.monthlyBudgetUsd.toFixed(2)}) within one day. Raise the budget or choose a smaller type.`, "budget");
      }
    }
  }

  // ── Environment lifecycle ───────────────────────────────────

  async create(input: Record<string, unknown>): Promise<EnvironmentInfo> {
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) throw new EnvError(400, "Enter a name for the environment.");
    const kind = String(input.kind ?? "").trim();
    if (!["local", "container", "cloud", "vps"].includes(kind)) throw new EnvError(400, "Choose an environment type: local, container, cloud or vps.");
    const provider = this.getProvider(kind);
    const botId = input.botId ? String(input.botId) : null;
    if (botId) this.store.getBot(botId);
    const projectId = input.projectId ? String(input.projectId) : null;
    const rawSpec = input.spec && typeof input.spec === "object" && !Array.isArray(input.spec) ? (input.spec as Record<string, any>) : {};
    const spec: Record<string, any> = {};
    if (kind === "container" || kind === "vps") {
      spec.image = typeof rawSpec.image === "string" && rawSpec.image.trim() ? rawSpec.image.trim().slice(0, 200) : undefined;
      spec.memoryMb = parseMemoryMb(rawSpec.memoryMb, 2048, 512, 32768);
      spec.cpus = parseCpus(rawSpec.cpus, 1);
      spec.diskMb = parseMemoryMb(rawSpec.diskMb, 8192, 512, 500_000);
      spec.containerRoot = "/home/ubuntu";
      if (kind === "vps") {
        if (!rawSpec.vpsHostId) throw new EnvError(400, "Choose a VPS host.");
        const host = this.db.prepare(`SELECT * FROM vps_hosts WHERE id = ?`).get(String(rawSpec.vpsHostId)) as Row | undefined;
        if (!host) throw new EnvError(404, "VPS host not found.");
        spec.vpsHostId = host.id;
      }
    } else if (kind === "cloud") {
      spec.serverType = String(rawSpec.serverType || "cx22").trim().slice(0, 40);
      spec.location = String(rawSpec.location || "helsinki").trim().slice(0, 40);
      spec.image = String(rawSpec.image || "ubuntu-24.04").trim().slice(0, 80);
      spec.memoryMb = null;
      spec.cpus = null;
    }
    const hourly = provider.costEstimate(spec).hourlyUsd;
    const probe = await provider.probe();
    if (!probe.available) throw new EnvError(409, probe.reason, "unavailable");
    if (kind === "local" && !this.localEnabled()) throw new EnvError(403, "Local computer use is off. Turn on explicit opt-in first.");
    this.checkQuotaForCreate(kind, botId, spec, hourly);

    const quota = this.quotaForBot(botId);
    const idlePolicy = {
      idleStopMinutes: input.idleStopMinutes !== undefined ? Math.max(0, Number(input.idleStopMinutes) || 0) : quota.idleStopMinutes,
      ttlHours: input.ttlHours !== undefined && input.ttlHours !== null && input.ttlHours !== "" ? Math.max(0.1, Number(input.ttlHours) || 0) : quota.ttlHours,
    };
    const id = randomUUID();
    const now = Date.now();
    const workspaceDir = join(this.dataDir, "environments", id, "volume");
    mkdirSync(workspaceDir, { recursive: true });
    const expiresAt = idlePolicy.ttlHours ? now + idlePolicy.ttlHours * 3_600_000 : null;
    this.db
      .prepare(
        `INSERT INTO environments (id, name, kind, bot_id, project_id, status, spec, workspace_dir, idle_policy, expires_at, last_activity_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'creating', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, name, kind, botId, projectId, JSON.stringify(spec), workspaceDir, JSON.stringify(idlePolicy), expiresAt, now, now, now);
    this.envEvent(id, "created", { kind, name, botId });
    this.audit("env.created", `Environment “${name}” created (${kind}).`, { environmentId: id, kind, botId });
    try {
      await this.runOperation(id, "create", async () => {
        const row = this.getRow(id);
        const result = await provider.create(this.providerContext(row));
        const sets: string[] = ["external_id = ?", "endpoint = ?", "preview_url = ?", "persistent_volume_id = ?", "status = 'running'", "error = ''", "updated_at = ?", "last_heartbeat_at = ?"];
        const vals: any[] = [result.externalId ?? null, result.endpoint ?? null, result.previewUrl ?? null, result.persistentVolumeId ?? null, Date.now(), Date.now()];
        if (result.details && Object.keys(result.details).length) {
          const nextSpec = { ...spec, ...(typeof result.details === "object" ? result.details : {}) };
          sets.push("spec = ?");
          vals.push(JSON.stringify(nextSpec));
        }
        vals.push(id);
        this.db.prepare(`UPDATE environments SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
      });
      if (botId) this.bindBot(id, botId, true);
      this.envEvent(id, "started", {});
      this.events.publish("environments.updated", { environmentId: id, status: "running" });
      return this.get(id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await provider.destroy(this.providerContext(this.getRow(id))).catch(() => undefined);
      // A failed create leaves no half-made environment row behind. The error is reported to the caller and in the audit log.
      try {
        this.db.prepare(`DELETE FROM environment_bindings WHERE environment_id = ?`).run(id);
        this.db.prepare(`DELETE FROM environment_snapshots WHERE environment_id = ?`).run(id);
        this.db.prepare(`DELETE FROM environment_metrics WHERE environment_id = ?`).run(id);
        this.db.prepare(`DELETE FROM viewer_tokens WHERE environment_id = ?`).run(id);
        this.db.prepare(`DELETE FROM environment_operations WHERE environment_id = ?`).run(id);
        this.db.prepare(`DELETE FROM environment_events WHERE environment_id = ?`).run(id);
        this.db.prepare(`DELETE FROM environments WHERE id = ?`).run(id);
      } catch {
        // cleanup must not hide the original error
      }
      this.audit("env.create_failed", `Environment creation failed: ${message.slice(0, 200)}`, { environmentId: id, kind });
      this.events.publish("environments.updated", { environmentId: id, status: "error" });
      throw err instanceof EnvError ? err : new EnvError(500, message);
    }
  }

  private requireRunning(row: Row): void {
    if (row.status !== "running") throw new EnvError(409, `The environment is ${row.status}. Start it first.`);
  }

  async start(id: string): Promise<EnvironmentInfo> {
    const row = this.getRow(id);
    if (row.status === "running") return this.get(id);
    const provider = this.getProvider(row.kind);
    if (row.kind === "local" && !this.localEnabled()) throw new EnvError(403, "Local computer use is off. Turn on explicit opt-in first.");
    const probe = await provider.probe();
    if (!probe.available) throw new EnvError(409, probe.reason);
    await this.runOperation(id, "start", async () => {
      await provider.start(this.providerContext(row));
      this.setStatus(id, "running", { error: "", last_heartbeat_at: Date.now(), last_activity_at: Date.now() });
    });
    this.envEvent(id, "started", {});
    this.audit("env.started", `Environment “${row.name}” started.`, { environmentId: id, kind: row.kind });
    return this.get(id);
  }

  async stop(id: string, reason = "manual"): Promise<EnvironmentInfo> {
    const row = this.getRow(id);
    if (row.status === "stopped") return this.get(id);
    const provider = this.getProvider(row.kind);
    const now = Date.now();
    await this.runOperation(id, "stop", async () => {
      await provider.stop(this.providerContext(row));
      this.recordCost(row, this.lastBilledAt(row), now);
      this.setStatus(id, "stopped", { control_lock: null, paused: 0 });
    });
    this.envEvent(id, "stopped", { reason });
    this.audit("env.stopped", `Environment “${row.name}” stopped.`, { environmentId: id, kind: row.kind, reason });
    return this.get(id);
  }

  async restart(id: string): Promise<EnvironmentInfo> {
    await this.stop(id, "restart");
    return this.start(id);
  }

  async destroy(id: string): Promise<{ ok: boolean }> {
    const row = this.getRow(id);
    const provider = this.getProvider(row.kind);
    const now = Date.now();
    await this.runOperation(id, "destroy", async () => {
      await provider.destroy(this.providerContext(row));
      if (row.status === "running") this.recordCost(row, this.lastBilledAt(row), now);
    });
    try {
      if (row.browser_profile_id) {
        const profile = this.browser.listProfiles().find((p) => p.id === row.browser_profile_id);
        if (profile && !profile.session) this.browser.deleteProfile(profile.id);
        else if (profile) await this.browser.stopSession(undefined, { profileId: profile.id }).catch(() => undefined);
      }
    } catch {
      // profile cleanup must not block environment delete
    }
    this.db.prepare(`DELETE FROM environment_bindings WHERE environment_id = ?`).run(id);
    this.db.prepare(`DELETE FROM environment_snapshots WHERE environment_id = ?`).run(id);
    this.db.prepare(`DELETE FROM environment_metrics WHERE environment_id = ?`).run(id);
    this.db.prepare(`DELETE FROM viewer_tokens WHERE environment_id = ?`).run(id);
    this.db.prepare(`DELETE FROM environments WHERE id = ?`).run(id);
    this.envEvent(id, "destroyed", {});
    this.audit("env.destroyed", `Environment “${row.name}” destroyed.`, { environmentId: id, kind: row.kind });
    this.events.publish("environments.updated", { environmentId: id, deleted: true });
    return { ok: true };
  }

  bindBot(id: string, botId: string, makeDefault = true): void {
    const row = this.getRow(id);
    this.store.getBot(botId);
    const now = Date.now();
    if (makeDefault) this.db.prepare(`UPDATE environment_bindings SET is_default = 0 WHERE bot_id = ?`).run(botId);
    this.db
      .prepare(`INSERT INTO environment_bindings (id, environment_id, bot_id, is_default, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(environment_id, bot_id) DO UPDATE SET is_default = excluded.is_default`)
      .run(randomUUID(), id, botId, makeDefault ? 1 : 0, now);
    this.db.prepare(`UPDATE environments SET bot_id = ?, updated_at = ? WHERE id = ?`).run(botId, now, id);
    this.audit("env.bound", `Environment “${row.name}” assigned to a bot.`, { environmentId: id, botId });
    this.events.publish("environments.updated", { environmentId: id, botId });
  }

  async reset(id: string, scope: string): Promise<EnvironmentInfo> {
    const row = this.getRow(id);
    const what = ["workspace", "browser", "full"].includes(scope) ? scope : "workspace";
    const provider = this.getProvider(row.kind);
    const wasRunning = row.status === "running";
    await this.runOperation(id, `reset_${what}`, async () => {
      if (what === "browser" || what === "full") {
        if (row.browser_profile_id) await this.browser.stopSession(undefined, { profileId: row.browser_profile_id }).catch(() => undefined);
        if (row.browser_profile_id) this.browser.resetProfile(row.browser_profile_id);
      }
      if (what === "workspace" || what === "full") {
        const dir = row.workspace_dir as string;
        if (dir && existsSync(dir)) {
          for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
        }
        if (wasRunning) {
          await provider.stop(this.providerContext(row)).catch(() => undefined);
          await provider.start(this.providerContext(row));
        }
      }
      if (what === "full") {
        this.db.prepare(`UPDATE environments SET spec = ? WHERE id = ?`).run(JSON.stringify({ ...JSON.parse(row.spec || "{}"), resetAt: Date.now() }), id);
      }
      this.setStatus(id, wasRunning ? "running" : row.status, { error: "", last_activity_at: Date.now() });
    });
    this.envEvent(id, "reset", { scope: what });
    this.audit("env.reset", `Environment “${row.name}” reset (${what}).`, { environmentId: id, scope: what });
    return this.get(id);
  }

  async snapshot(id: string, label = ""): Promise<EnvironmentSnapshot> {
    const row = this.getRow(id);
    const provider = this.getProvider(row.kind);
    if (!provider.capabilities().snapshot) throw new EnvError(400, "This environment type does not support snapshots.");
    const res = await this.runOperation(id, "snapshot", async () => provider.snapshot(this.providerContext(row)));
    const snap: EnvironmentSnapshot = { id: randomUUID(), environmentId: id, providerSnapshotId: res.snapshotId, label: String(label).slice(0, 120) || `Snapshot ${new Date().toLocaleString()}`, createdAt: Date.now() };
    this.db.prepare(`INSERT INTO environment_snapshots (id, environment_id, provider_snapshot_id, label, created_at) VALUES (?, ?, ?, ?, ?)`).run(snap.id, id, snap.providerSnapshotId, snap.label, snap.createdAt);
    this.envEvent(id, "snapshot", { snapshotId: snap.id });
    this.audit("env.snapshot", `Snapshot created for “${row.name}”.`, { environmentId: id, snapshotId: snap.id });
    return snap;
  }

  async restore(id: string, snapshotId: string): Promise<EnvironmentInfo> {
    const row = this.getRow(id);
    const snap = this.db.prepare(`SELECT * FROM environment_snapshots WHERE id = ? AND environment_id = ?`).get(snapshotId, id) as Row | undefined;
    if (!snap) throw new EnvError(404, "Snapshot not found for this environment.");
    const provider = this.getProvider(row.kind);
    await this.runOperation(id, "restore", async () => {
      const res = await provider.restore(this.providerContext(row), snap.provider_snapshot_id);
      if (res.externalId !== undefined || res.previewUrl !== undefined || res.endpoint !== undefined) {
        this.db
          .prepare(`UPDATE environments SET external_id = COALESCE(?, external_id), preview_url = COALESCE(?, preview_url), endpoint = COALESCE(?, endpoint), updated_at = ? WHERE id = ?`)
          .run(res.externalId ?? null, res.previewUrl ?? null, res.endpoint ?? null, Date.now(), id);
      }
      this.setStatus(id, "running", { error: "" });
    });
    this.envEvent(id, "restored", { snapshotId });
    this.audit("env.restored", `Snapshot restored for “${row.name}”.`, { environmentId: id, snapshotId });
    return this.get(id);
  }

  async metrics(id: string): Promise<ProviderMetrics> {
    const row = this.getRow(id);
    const provider = this.getProvider(row.kind);
    const m = await provider.metrics(this.providerContext(row));
    this.db
      .prepare(`INSERT INTO environment_metrics (id, environment_id, cpu_percent, memory_mb, disk_mb, extra, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), id, m.cpuPercent, m.memoryMb, m.diskMb, JSON.stringify(m.extra ?? {}), Date.now());
    this.db.prepare(`UPDATE environments SET last_heartbeat_at = ? WHERE id = ?`).run(Date.now(), id);
    return m;
  }

  async screenshot(id: string): Promise<EnvironmentScreenshot> {
    const row = this.getRow(id);
    this.requireRunning(row);
    const provider = this.getProvider(row.kind);
    if (!provider.capabilities().screenshot) throw new EnvError(400, "This environment type does not support screen capture.");
    try {
      const shot = await provider.screenshot(this.providerContext(row));
      this.touch(id);
      return { dataUrl: shot.dataUrl, width: shot.width, height: shot.height, capturedAt: Date.now() };
    } catch (err) {
      throw err instanceof EnvError ? err : new EnvError(500, "Screen capture failed.");
    }
  }

  private activeLock(row: Row, now = Date.now()): any {
    if (!row.control_lock) return null;
    try {
      const lock = JSON.parse(row.control_lock);
      if (!lock || typeof lock.until !== "number" || lock.until <= now) return null;
      return lock;
    } catch {
      return null;
    }
  }

  async input(id: string, action: EnvironmentInputAction, opts: { asAgent?: boolean } = {}): Promise<{ ok: boolean }> {
    const row = this.getRow(id);
    this.requireRunning(row);
    const lock = this.activeLock(row);
    if (opts.asAgent) {
      if (row.paused || lock) throw new EnvError(409, "Agent input is paused because a person has control of this desktop. Release control to let the agent act again.");
    } else {
      if (!lock) throw new EnvError(409, "Take control before you send input. The preview is view-only until you take control.");
    }
    const provider = this.getProvider(row.kind);
    if (!provider.capabilities().input) throw new EnvError(400, "This environment type does not support desktop input.");
    await provider.input(this.providerContext(row), action);
    this.touch(id);
    if (!opts.asAgent) this.envEvent(id, "human_input", { type: action.type });
    this.events.publish("environments.updated", { environmentId: id, activity: true });
    return { ok: true };
  }

  async exec(id: string, command: string[], opts: { asAgent?: boolean } = {}): Promise<{ output: string }> {
    const row = this.getRow(id);
    if (!Array.isArray(command) || command.length === 0 || command.some((c) => typeof c !== "string" || !c.length)) {
      throw new EnvError(400, "command is required and each argument must be a non-empty string.");
    }
    this.requireRunning(row);
    const lock = this.activeLock(row);
    if (opts.asAgent && (row.paused || lock)) throw new EnvError(409, "Agent input is paused because a person has control of this desktop.");
    const provider = this.getProvider(row.kind);
    const out = await provider.exec(this.providerContext(row), command);
    this.touch(id);
    return out;
  }

  // ── Preview viewer tokens and takeover ─────────────────────

  issueViewerToken(id: string, ttlSec = 120): { token: string; expiresAt: number } {
    const row = this.getRow(id);
    if (row.status !== "running") throw new EnvError(409, "Start the environment before you open its preview.");
    const { token, hash, id: tokenId } = newViewerSecret();
    const now = Date.now();
    const ttl = Math.max(10, Math.min(600, Math.floor(Number(ttlSec) || 120)));
    const expiresAt = now + ttl * 1000;
    this.db.prepare(`INSERT INTO viewer_tokens (id, token_hash, environment_id, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)`).run(tokenId, hash, id, expiresAt, now);
    this.audit("env.viewer_token", `Preview token issued for environment “${row.name}”.`, { environmentId: id, expiresAt });
    return { token, expiresAt };
  }

  /** Exchange a one-time viewer token for the preview state. Returns null when invalid, expired or reused. */
  claimViewerToken(id: string, token: string): { environment: EnvironmentInfo; tokenId: string; expiresAt: number } | null {
    this.getRow(id);
    const hash = hashViewerToken(token);
    const row = this.db.prepare(`SELECT * FROM viewer_tokens WHERE token_hash = ? AND environment_id = ?`).get(hash, id) as Row | undefined;
    if (!row) return null;
    if (row.used_at) return null;
    if (row.expires_at <= Date.now()) return null;
    const upd = this.db.prepare(`UPDATE viewer_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL`).run(Date.now(), row.id);
    if (Number(upd.changes) !== 1) return null;
    return { environment: this.get(id), tokenId: row.id, expiresAt: row.expires_at };
  }

  previewView(id: string): { environment: EnvironmentInfo; capabilities: EnvCapabilities; locked: boolean; lock: any; paused: boolean } {
    const info = this.get(id);
    const row = this.getRow(id);
    return {
      environment: info,
      capabilities: this.getProvider(row.kind).capabilities(),
      locked: Boolean(this.activeLock(row)),
      lock: this.activeLock(row),
      paused: info.paused,
    };
  }

  acquireTakeover(id: string, ttlSec = 120): { lock: { owner: string; acquiredAt: number; until: number } } {
    const row = this.getRow(id);
    this.requireRunning(row);
    const now = Date.now();
    const existing = this.activeLock(row, now);
    if (existing) throw new EnvError(409, "Someone already has control of this desktop.");
    const ttl = Math.max(15, Math.min(900, Math.floor(Number(ttlSec) || 120)));
    const lock = { owner: "owner", acquiredAt: now, until: now + ttl * 1000 };
    this.db.prepare(`UPDATE environments SET control_lock = ?, paused = 1, updated_at = ? WHERE id = ?`).run(JSON.stringify(lock), now, id);
    this.envEvent(id, "takeover_started", { until: lock.until });
    this.audit("env.takeover_started", `Owner took control of “${row.name}”.`, { environmentId: id, until: lock.until });
    this.events.publish("environments.updated", { environmentId: id, takeover: true });
    return { lock };
  }

  releaseTakeover(id: string): { ok: boolean } {
    const row = this.getRow(id);
    this.db.prepare(`UPDATE environments SET control_lock = NULL, paused = 0, updated_at = ? WHERE id = ?`).run(Date.now(), id);
    this.envEvent(id, "takeover_released", {});
    this.audit("env.takeover_released", `Owner released control of “${row.name}”.`, { environmentId: id });
    this.events.publish("environments.updated", { environmentId: id, takeover: false });
    return { ok: true };
  }

  // ── VPS hosts ──────────────────────────────────────────────

  listVpsHosts(): VpsHost[] {
    const rows = this.db.prepare(`SELECT * FROM vps_hosts ORDER BY created_at ASC`).all() as Row[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      host: r.host,
      port: r.port,
      sshUser: r.ssh_user,
      keyConfigured: this.vault.hasSecret(r.key_secret_id),
      hostKeyFingerprint: r.host_key_fingerprint || "",
      lastCheck: r.last_check || "",
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  private getVpsRow(id: string): Row {
    const row = this.db.prepare(`SELECT * FROM vps_hosts WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new EnvError(404, "VPS host not found.");
    return row;
  }

  async addVpsHost(input: Record<string, unknown>): Promise<VpsHost> {
    const name = String(input.name ?? "").trim().slice(0, 80);
    const host = String(input.host ?? "").trim().toLowerCase();
    const sshUser = String(input.sshUser ?? input.user ?? "").trim();
    const port = Number(input.port ?? 22) || 22;
    const privateKey = String(input.privateKey ?? "").trim();
    if (!name) throw new EnvError(400, "Enter a name for the VPS host.");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host)) throw new EnvError(400, "Enter a valid host name or IP address.");
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(sshUser)) throw new EnvError(400, "Enter a valid SSH user name.");
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new EnvError(400, "The SSH port must be from 1 to 65535.");
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey)) throw new EnvError(400, "Paste the SSH private key in OpenSSH format.");
    if (privateKey.length > 20_000) throw new EnvError(400, "That private key is too long.");
    const id = randomUUID();
    const keyPath = join(this.dataDir, "environments", "ssh", `key-${id}`);
    const knownHosts = join(this.dataDir, "environments", "ssh", "known_hosts");
    mkdirSync(join(this.dataDir, "environments", "ssh"), { recursive: true });
    // Verify the host key first. Never skip host key checking.
    const scan = await runProcess("ssh-keyscan", ["-p", String(port), "-T", "8", "-t", "ed25519,ecdsa,rsa", host], { timeoutMs: 12_000 });
    const lines = scan.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (lines.length === 0) throw new EnvError(400, `Could not read the SSH host key from ${host}:${port}. Check the host, port and network.`);
    const fingerprint = hostKeyFingerprint(lines[0]);
    const expected = String(input.hostKeyFingerprint ?? "").trim();
    if (expected && expected !== fingerprint) {
      throw new EnvError(400, `Host key fingerprint mismatch. Expected ${expected}, but the server gave ${fingerprint}. The connection was not saved.`);
    }
    const secretId = `env:vps:${id}:key`;
    this.vault.setSecret(secretId, `${privateKey}\n`);
    writeFileSync(keyPath, `${privateKey.trim()}\n`, { encoding: "utf8", mode: 0o600 });
    const existing = existsSync(knownHosts) ? readFileSync(knownHosts, "utf8") : "";
    writeFileSync(knownHosts, `${existing}${existing && !existing.endsWith("\n") ? "\n" : ""}${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO vps_hosts (id, name, host, port, ssh_user, key_secret_id, host_key_fingerprint, known_hosts_path, last_check, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`)
      .run(id, name, host, port, sshUser, secretId, fingerprint, knownHosts, now, now);
    this.audit("env.vps_host_added", `VPS host “${name}” added with verified host key.`, { hostId: id, host, port, fingerprint });
    return this.listVpsHosts().find((h) => h.id === id)!;
  }

  async testVpsHost(id: string): Promise<{ ok: boolean; detail: string }> {
    const host = this.getVpsRow(id);
    const keyPath = join(this.dataDir, "environments", "ssh", `key-${host.id}`);
    const args = ["-i", keyPath, "-p", String(host.port), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", `UserKnownHostsFile=${host.known_hosts_path}`, "-o", "ConnectTimeout=10", "-o", "IdentitiesOnly=yes", `${host.ssh_user}@${host.host}`, "docker info --format '{{.ServerVersion}}'"];
    const res = await runProcess("ssh", args, { timeoutMs: 20_000 });
    const detail = res.code === 0 ? `Connected. Docker ${res.stdout.trim()} is ready.` : `Connection failed: ${(res.stderr || res.stdout).trim().slice(0, 300)}`;
    this.db.prepare(`UPDATE vps_hosts SET last_check = ?, updated_at = ? WHERE id = ?`).run(detail, Date.now(), id);
    return { ok: res.code === 0, detail };
  }

  deleteVpsHost(id: string): { ok: boolean } {
    const host = this.getVpsRow(id);
    this.db.prepare(`DELETE FROM vps_hosts WHERE id = ?`).run(id);
    try {
      this.vault.deleteSecret(host.key_secret_id);
    } catch {
      // ignore
    }
    try {
      unlinkSync(join(this.dataDir, "environments", "ssh", `key-${id}`));
    } catch {
      // ignore
    }
    this.audit("env.vps_host_deleted", `VPS host “${host.name}” removed.`, { hostId: id });
    return { ok: true };
  }

  // ── Provisioning pipeline ──────────────────────────────────

  private normalizePlan(input: Record<string, unknown>): { plan: ProvisioningPlanInput; valid: boolean } {
    const raw = input.plan && typeof input.plan === "object" ? (input.plan as Record<string, unknown>) : input;
    const plan: ProvisioningPlanInput = {
      name: String(raw.name ?? "").trim().slice(0, 80),
      role: String(raw.role ?? "").trim().slice(0, 120),
      description: String(raw.description ?? "").trim().slice(0, 2000),
      personality: String(raw.personality ?? "").trim().slice(0, 2000),
      soul: String(raw.soul ?? "").trim().slice(0, 20_000),
      model: raw.model ? String(raw.model) : null,
      environment: null,
      browser: raw.browser === true,
      browserMode: raw.browserMode === "hosted" ? "hosted" : "builtin",
      budgetUsd: raw.budgetUsd !== undefined && raw.budgetUsd !== null && raw.budgetUsd !== "" ? Number(raw.budgetUsd) : null,
      idleStopMinutes: raw.idleStopMinutes !== undefined ? Number(raw.idleStopMinutes) : undefined,
      ttlHours: raw.ttlHours !== undefined && raw.ttlHours !== null && raw.ttlHours !== "" ? Number(raw.ttlHours) : null,
      approvePaid: raw.approvePaid === true,
    };
    if (raw.environment && typeof raw.environment === "object") {
      const e = raw.environment as Record<string, unknown>;
      plan.environment = {
        kind: String(e.kind ?? "").trim(),
        image: e.image ? String(e.image) : undefined,
        serverType: e.serverType ? String(e.serverType) : undefined,
        location: e.location ? String(e.location) : undefined,
        vpsHostId: e.vpsHostId ? String(e.vpsHostId) : undefined,
        memoryMb: e.memoryMb !== undefined ? Number(e.memoryMb) : undefined,
        cpus: e.cpus !== undefined ? Number(e.cpus) : undefined,
        diskMb: e.diskMb !== undefined ? Number(e.diskMb) : undefined,
      };
    }
    return { plan, valid: Boolean(plan.name) };
  }

  async provisioningPreview(input: Record<string, unknown>): Promise<ProvisioningPreview> {
    const { plan } = this.normalizePlan(input);
    const steps: ProvisioningStep[] = [];
    const blockers: string[] = [];
    const paidSteps: string[] = [];
    let hourly: number | null = null;
    let requiresApproval = false;

    if (!plan.name) blockers.push("A bot name is required.");
    steps.push({ stepKey: "plan", title: "Review plan", status: "pending" });
    steps.push({ stepKey: "bot", title: `Create bot “${plan.name || "unnamed"}”`, status: "pending" });
    steps.push({ stepKey: "workspace", title: "Create workspace folder and memory file", status: "pending" });
    if (plan.environment) {
      const env = plan.environment;
      if (!["local", "container", "cloud", "vps"].includes(env.kind)) blockers.push("Choose a valid environment type.");
      else {
        const provider = this.getProvider(env.kind);
        const probe = await provider.probe();
        if (!probe.available) blockers.push(probe.reason);
        if (env.kind === "local" && !this.localEnabled()) blockers.push("Local computer use is off. Turn on explicit opt-in first.");
        if (env.kind === "vps" && !env.vpsHostId) blockers.push("Choose a VPS host.");
        if (env.kind === "vps" && env.vpsHostId) {
          const host = this.db.prepare(`SELECT id FROM vps_hosts WHERE id = ?`).get(env.vpsHostId) as Row | undefined;
          if (!host) blockers.push("VPS host not found.");
        }
        const spec: Record<string, any> = { serverType: env.serverType, memoryMb: env.memoryMb, cpus: env.cpus };
        const est = provider.costEstimate(spec);
        hourly = est.hourlyUsd;
        const paid = !FREE_KINDS.has(env.kind) && (est.hourlyUsd === null || est.hourlyUsd > 0);
        if (paid) {
          paidSteps.push("environment");
          requiresApproval = true;
        }
        steps.push({
          stepKey: "environment",
          title: `Create ${env.kind} environment${env.image ? ` (${env.image})` : ""}`,
          status: "pending",
          requiresApproval: paid,
          estimatedUsd: est.hourlyUsd === null ? null : Math.round(est.hourlyUsd * 730 * 100) / 100,
        });
        try {
          this.checkQuotaForCreate(env.kind, null, spec, est.hourlyUsd);
        } catch (err) {
          blockers.push(err instanceof Error ? err.message : "Quota check failed.");
        }
      }
    }
    if (plan.browser) {
      const mode = plan.browserMode === "hosted" ? "hosted" : "builtin";
      if (mode === "hosted" && !this.vault.getSecret("env:browser:hosted")) blockers.push("Add a hosted browser API token before you use a hosted browser profile.");
      if (mode === "builtin" && !this.browser.browserExecutable()) blockers.push("No Chromium browser was found on the server. Set the browser executable path in computer settings.");
      steps.push({ stepKey: "browser", title: `Create ${mode} browser profile`, status: "pending" });
    }
    steps.push({ stepKey: "budget", title: "Set bot budget and permissions", status: "pending" });
    steps.push({ stepKey: "health", title: "Run health check", status: "pending" });
    steps.push({ stepKey: "activate", title: "Activate bot", status: "pending" });
    const estimatedHourlyUsd = hourly;
    const estimatedMonthlyUsd = hourly === null ? null : Math.round(hourly * 730 * 100) / 100;
    return { steps, estimatedMonthlyUsd, estimatedHourlyUsd, requiresApproval, paidSteps, blockers };
  }

  async provisioningRun(input: Record<string, unknown>): Promise<ProvisioningRun> {
    const { plan, valid } = this.normalizePlan(input);
    if (!valid) throw new EnvError(400, "A bot name is required.");
    const preview = await this.provisioningPreview(input);
    if (preview.requiresApproval && !plan.approvePaid) {
      throw new EnvError(402, "This plan creates a paid resource and needs your approval. Review the cost, then approve the paid steps before you run it.", "approval_required");
    }
    const hardBlockers = preview.blockers.filter((b) => !/budget|quota/i.test(b) || plan.environment);
    if (preview.blockers.length > 0) throw new EnvError(409, preview.blockers.join(" "), "blocked");

    const runId = randomUUID();
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO provisioning_runs (id, plan, status, approval_required, approved, estimated_usd, result, error, created_at, finished_at) VALUES (?, ?, 'running', ?, ?, ?, '{}', '', ?, NULL)`)
      .run(runId, JSON.stringify(plan), preview.requiresApproval ? 1 : 0, plan.approvePaid ? 1 : 0, preview.estimatedMonthlyUsd, now);
    void hardBlockers;
    const created: { botId?: string; environmentId?: string; profileId?: string } = {};
    const receipts: Record<string, Record<string, unknown>> = {};
    const stepDefs = preview.steps;
    let currentStep = "plan";
    try {
      for (const step of stepDefs) {
        currentStep = step.stepKey;
        const stepId = randomUUID();
        const startedAt = Date.now();
        this.db.prepare(`INSERT INTO provisioning_steps (id, run_id, step_key, title, status, receipt, error, started_at, finished_at) VALUES (?, ?, ?, ?, 'running', '{}', '', ?, NULL)`).run(stepId, runId, step.stepKey, step.title, startedAt);
        const receipt = await this.runProvisioningStep(step.stepKey, plan, created, preview);
        receipts[step.stepKey] = receipt;
        this.db.prepare(`UPDATE provisioning_steps SET status = 'done', receipt = ?, finished_at = ? WHERE id = ?`).run(JSON.stringify(receipt), Date.now(), stepId);
      }
      this.db.prepare(`UPDATE provisioning_runs SET status = 'done', result = ?, finished_at = ? WHERE id = ?`).run(JSON.stringify({ ...created, receipts }), Date.now(), runId);
      this.audit("env.provisioned", `Bot “${plan.name}” provisioned.`, { runId, ...created });
      this.events.publish("environments.updated", { provisioningRunId: runId, status: "done" });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.db.prepare(`UPDATE provisioning_steps SET status = 'failed', error = ?, finished_at = ? WHERE run_id = ? AND status = 'running'`).run(message.slice(0, 500), Date.now(), runId);
      // Record the steps that never ran so the receipt shows the full plan.
      const failedIndex = stepDefs.findIndex((s) => s.stepKey === currentStep);
      for (const s of stepDefs.slice(failedIndex + 1)) {
        const exists = this.db.prepare(`SELECT 1 AS x FROM provisioning_steps WHERE run_id = ? AND step_key = ?`).get(runId, s.stepKey);
        if (!exists) {
          this.db
            .prepare(`INSERT INTO provisioning_steps (id, run_id, step_key, title, status, receipt, error, started_at, finished_at) VALUES (?, ?, ?, ?, 'skipped', '{}', '', ?, ?)`)
            .run(randomUUID(), runId, s.stepKey, s.title, Date.now(), Date.now());
        }
      }
      // Roll back in reverse order. Provider cleanup failures leave a note but do not hide the original error.
      const rollbackNotes: string[] = [];
      if (created.profileId) {
        try {
          await this.browser.stopSession(undefined, { profileId: created.profileId }).catch(() => undefined);
          this.browser.deleteProfile(created.profileId);
        } catch (e) {
          rollbackNotes.push(`browser profile ${created.profileId}: ${e instanceof Error ? e.message : "cleanup failed"}`);
        }
      }
      if (created.environmentId) {
        try {
          await this.destroy(created.environmentId);
        } catch (e) {
          rollbackNotes.push(`environment ${created.environmentId}: ${e instanceof Error ? e.message : "cleanup failed"}`);
        }
      }
      if (created.botId) {
        try {
          this.db.prepare(`DELETE FROM environment_quotas WHERE scope = 'bot' AND scope_id = ?`).run(created.botId);
          this.store.botAction(created.botId, "delete");
          this.store.botAction(created.botId, "delete_permanent");
        } catch (e) {
          rollbackNotes.push(`bot ${created.botId}: ${e instanceof Error ? e.message : "cleanup failed"}`);
        }
      }
      this.db.prepare(`UPDATE provisioning_steps SET status = 'skipped' WHERE run_id = ? AND status = 'pending'`).run(runId);
      this.db
        .prepare(`UPDATE provisioning_runs SET status = 'rolled_back', result = ?, error = ?, finished_at = ? WHERE id = ?`)
        .run(JSON.stringify({ ...created, receipts, rollbackNotes }), message.slice(0, 500), Date.now(), runId);
      this.audit("env.provision_failed", `Provisioning failed and rolled back: ${message.slice(0, 200)}`, { runId, step: currentStep });
      this.events.publish("environments.updated", { provisioningRunId: runId, status: "rolled_back" });
    }
    return this.getProvisioningRun(runId);
  }

  private async runProvisioningStep(stepKey: string, plan: ProvisioningPlanInput, created: { botId?: string; environmentId?: string; profileId?: string }, preview: ProvisioningPreview): Promise<Record<string, unknown>> {
    if (stepKey === "plan") return { requiresApproval: preview.requiresApproval, paidSteps: preview.paidSteps };
    if (stepKey === "bot") {
      const bot = this.store.createBot({
        name: plan.name,
        role: plan.role ?? "",
        description: plan.description ?? "",
        personality: plan.personality ?? "",
        soul: plan.soul ?? "",
        model: plan.model ?? null,
      });
      created.botId = bot.id;
      return { botId: bot.id };
    }
    if (stepKey === "workspace") {
      const botId = created.botId!;
      const bot = this.store.getBot(botId);
      const dir = ensureBotWorkspace(this.dataDir, botId, bot.name);
      const memoryPath = join(dir, "memory", "MEMORY.md");
      if (!existsSync(memoryPath)) writeFileSync(memoryPath, `# ${bot.name} memory\n\nProvisioned by the OpenCrew pipeline.\n`, "utf8");
      return { workspaceDir: dir };
    }
    if (stepKey === "environment") {
      const envPlan = plan.environment!;
      const env = await this.create({
        name: `${plan.name} computer`.slice(0, 80),
        kind: envPlan.kind,
        botId: created.botId,
        spec: {
          image: envPlan.image,
          serverType: envPlan.serverType,
          location: envPlan.location,
          vpsHostId: envPlan.vpsHostId,
          memoryMb: envPlan.memoryMb,
          cpus: envPlan.cpus,
          diskMb: envPlan.diskMb,
        },
        idleStopMinutes: plan.idleStopMinutes,
        ttlHours: plan.ttlHours,
      });
      created.environmentId = env.id;
      return { environmentId: env.id, status: env.status, previewUrl: env.previewUrl };
    }
    if (stepKey === "browser") {
      const mode = plan.browserMode === "hosted" ? "hosted" : "builtin";
      const profile = this.browser.createProfile(created.botId!, { mode, name: `${plan.name} browser` });
      created.profileId = profile.id;
      if (created.environmentId) {
        this.db.prepare(`UPDATE environments SET browser_profile_id = ?, updated_at = ? WHERE id = ?`).run(profile.id, Date.now(), created.environmentId);
      }
      return { profileId: profile.id, mode };
    }
    if (stepKey === "budget") {
      const botId = created.botId!;
      this.audit("env.provision_budget", `Budget step for “${plan.name}”.`, { botId, budgetUsd: plan.budgetUsd ?? null });
      this.setQuota({ scope: "bot", scopeId: botId, monthlyBudgetUsd: plan.budgetUsd ?? null });
      return { budgetUsd: plan.budgetUsd ?? null };
    }
    if (stepKey === "health") {
      let envOk: string | null = null;
      if (created.environmentId) {
        const env = this.get(created.environmentId);
        envOk = env.status;
        if (env.status !== "running") throw new EnvError(500, `The environment is ${env.status} after creation.`);
      }
      return { botOk: Boolean(this.store.getBot(created.botId!)), environment: envOk, profileId: created.profileId ?? null };
    }
    if (stepKey === "activate") {
      this.events.publish("bot.updated", { bot: this.store.getBot(created.botId!) });
      return { active: true };
    }
    return {};
  }

  getProvisioningRun(id: string): ProvisioningRun {
    const row = this.db.prepare(`SELECT * FROM provisioning_runs WHERE id = ?`).get(id) as Row | undefined;
    if (!row) throw new EnvError(404, "Provisioning run not found.");
    const steps = (this.db.prepare(`SELECT * FROM provisioning_steps WHERE run_id = ? ORDER BY started_at ASC, rowid ASC`).all(id) as Row[]).map((s) => {
      let receipt: Record<string, unknown> = {};
      try {
        receipt = JSON.parse(s.receipt || "{}");
      } catch {
        receipt = {};
      }
      return { id: s.id, stepKey: s.step_key, title: s.title, status: s.status, receipt, error: s.error, startedAt: s.started_at ?? null, finishedAt: s.finished_at ?? null } satisfies ProvisioningStep;
    });
    return {
      id: row.id,
      plan: JSON.parse(row.plan || "{}"),
      status: row.status,
      approvalRequired: Boolean(row.approval_required),
      approved: Boolean(row.approved),
      estimatedUsd: row.estimated_usd ?? null,
      result: JSON.parse(row.result || "{}"),
      error: row.error ?? "",
      createdAt: row.created_at,
      finishedAt: row.finished_at ?? null,
      steps,
    };
  }

  listProvisioningRuns(limit = 30): ProvisioningRun[] {
    const rows = this.db.prepare(`SELECT id FROM provisioning_runs ORDER BY created_at DESC LIMIT ?`).all(limit) as Row[];
    return rows.map((r) => this.getProvisioningRun(String(r.id)));
  }

  // ── Sweeper: idle stop, TTL, orphans ───────────────────────

  async sweep(now = Date.now()): Promise<{ idleStopped: number; ttlDestroyed: number; orphansCleaned: number; staleOperations: number; billed: number }> {
    let idleStopped = 0;
    let ttlDestroyed = 0;
    let orphansCleaned = 0;
    let billed = 0;
    const rows = this.db.prepare(`SELECT * FROM environments WHERE status != 'destroyed'`).all() as Row[];
    const botIds = new Set((this.db.prepare(`SELECT id FROM bots`).all() as Row[]).map((r) => String(r.id)));
    for (const row of rows) {
      // Bill running paid environments once an hour.
      if (row.status === "running") {
        const since = this.lastBilledAt(row);
        if (now - since >= 3_600_000) {
          this.recordCost(row, since, now);
          billed += 1;
        }
      }
      // TTL expiry destroys the environment.
      if (row.expires_at && Number(row.expires_at) <= now) {
        try {
          await this.destroy(row.id);
          ttlDestroyed += 1;
        } catch (err) {
          this.db.prepare(`UPDATE environments SET status = 'error', error = ?, updated_at = ? WHERE id = ?`).run(`TTL cleanup failed: ${err instanceof Error ? err.message : "unknown"}`.slice(0, 400), Date.now(), row.id);
        }
        continue;
      }
      // Bot deleted: the environment is an orphan and gets removed.
      if (row.bot_id && !botIds.has(String(row.bot_id))) {
        try {
          await this.destroy(row.id);
          orphansCleaned += 1;
        } catch {
          // will retry next sweep
        }
        continue;
      }
      // Idle stop.
      if (row.status === "running") {
        let policy: { idleStopMinutes?: number | null } = {};
        try {
          policy = JSON.parse(row.idle_policy || "{}");
        } catch {
          policy = {};
        }
        const minutes = policy.idleStopMinutes && policy.idleStopMinutes > 0 ? policy.idleStopMinutes : 0;
        const last = Number(row.last_activity_at ?? row.updated_at ?? row.created_at);
        if (minutes > 0 && now - last >= minutes * 60_000) {
          try {
            await this.stop(row.id, "idle");
            idleStopped += 1;
          } catch (err) {
            this.db.prepare(`UPDATE environments SET error = ?, updated_at = ? WHERE id = ?`).run(`Idle stop failed: ${err instanceof Error ? err.message : "unknown"}`.slice(0, 400), Date.now(), row.id);
          }
        }
      }
    }
    const stale = this.db.prepare(`UPDATE environment_operations SET status = 'failed', detail = 'Interrupted operation cleared by sweeper.', finished_at = ? WHERE status = 'running' AND started_at < ?`).run(now, now - 30 * 60_000);
    const staleOperations = Number(stale.changes ?? 0);
    // Bill environments stopped outside the normal stop path (for example server restart marking them stopped).
    const stoppedPaid = this.db.prepare(`SELECT * FROM environments WHERE status = 'stopped'`).all() as Row[];
    for (const row of stoppedPaid) {
      const since = this.lastBilledAt(row);
      if (now - since > 60_000) {
        this.recordCost(row, since, now);
      }
    }
    return { idleStopped, ttlDestroyed, orphansCleaned, staleOperations, billed };
  }

  startSweeper(intervalMs = 30_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweep().catch((err) => this.logger.error("Environment sweep failed", { error: err instanceof Error ? err.message : String(err) }));
    }, intervalMs);
    this.timer.unref?.();
  }

  stopSweeper(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** On restart, environments that claimed to be running are checked again through the provider. */
  async recoverInterrupted(): Promise<void> {
    const rows = this.db.prepare(`SELECT * FROM environments WHERE status IN ('creating', 'starting', 'resetting')`).all() as Row[];
    for (const row of rows) {
      try {
        const provider = this.getProvider(row.kind);
        const info = await provider.status(this.providerContext(row));
        if (info.state === "running") this.setStatus(row.id, "running", { last_heartbeat_at: Date.now() });
        else this.setStatus(row.id, "stopped", { control_lock: null, paused: 0 });
      } catch {
        this.setStatus(row.id, "error", { error: "Server restarted before the environment was ready." });
      }
    }
    // Locks never survive a restart: the owner must take control again.
    this.db.prepare(`UPDATE environments SET control_lock = NULL, paused = 0 WHERE control_lock IS NOT NULL OR paused != 0`).run();
  }

  // ── Agent tools and screenshot saving ──────────────────────

  saveScreenshotArtifact(input: { botId: string; dataUrl: string; label: string; environmentId?: string; threadId?: string | null }): { id: string; name: string } | null {
    if (!this.artifacts) return null;
    const match = /^data:image\/png;base64,(.+)$/.exec(input.dataUrl);
    if (!match) return null;
    const data = Buffer.from(match[1], "base64");
    if (data.length === 0 || data.length > 10 * 1024 * 1024) return null;
    const name = `${(input.label || "screenshot").replace(/[^a-zA-Z0-9 _-]/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "screenshot"}-${Date.now()}.png`;
    const art = this.artifacts.create({
      name,
      data,
      mime: "image/png",
      ownerBotId: input.botId,
      threadId: input.threadId ?? null,
      tags: ["screenshot"],
      note: input.environmentId ? `Screenshot from environment ${input.environmentId}` : "Screenshot",
    });
    return { id: art.id, name: art.name };
  }

  private environmentForBot(botId: string): Row | null {
    const binding = this.db
      .prepare(`SELECT e.* FROM environment_bindings b JOIN environments e ON e.id = b.environment_id WHERE b.bot_id = ? ORDER BY b.is_default DESC, b.created_at ASC LIMIT 1`)
      .get(botId) as Row | undefined;
    if (binding) return binding;
    const direct = this.db.prepare(`SELECT * FROM environments WHERE bot_id = ? ORDER BY created_at DESC LIMIT 1`).get(botId) as Row | undefined;
    return direct ?? null;
  }

  /** Tool entry point called by the turn runtime for computer_* and browser_* tools. */
  async runTool(botId: string, name: string, args: Record<string, unknown>, ctx: { threadId?: string | null } = {}): Promise<{ output: string; summary: string }> {
    if (name.startsWith("browser_")) return this.browser.runTool(botId, name, args);
    const row = this.environmentForBot(botId);
    if (!row) {
      if (name === "computer_screenshot" || name === "computer_action") {
        return { output: "This bot has no assigned computer environment. The owner can create one on the Computers page and assign it to this bot.", summary: "No computer environment" };
      }
      throw new EnvError(400, `Unknown environment tool “${name}”.`);
    }
    if (name === "computer_screenshot") {
      this.requireRunning(row);
      const provider = this.getProvider(row.kind);
      const shot = await provider.screenshot(this.providerContext(row));
      const saved = this.saveScreenshotArtifact({ botId, dataUrl: shot.dataUrl, label: typeof args.label === "string" ? args.label : "Computer screenshot", environmentId: row.id, threadId: ctx.threadId ?? null });
      this.touch(row.id);
      return {
        output: JSON.stringify({ environment: row.name, artifactId: saved?.id ?? null, artifactName: saved?.name ?? null, note: saved ? "Screenshot saved as an artifact." : "Screenshot captured." }),
        summary: `Screenshot of ${row.name}`,
      };
    }
    if (name === "computer_action") {
      this.requireRunning(row);
      const action: EnvironmentInputAction = {
        type: String(args.type ?? "") as EnvironmentInputAction["type"],
        x: args.x !== undefined ? Number(args.x) : undefined,
        y: args.y !== undefined ? Number(args.y) : undefined,
        text: typeof args.text === "string" ? args.text : undefined,
        key: typeof args.key === "string" ? args.key : undefined,
        deltaY: args.deltaY !== undefined ? Number(args.deltaY) : undefined,
      };
      if (!["click", "move", "type", "key", "scroll"].includes(action.type)) throw new EnvError(400, "type must be click, move, type, key or scroll.");
      await this.input(row.id, action, { asAgent: true });
      return { output: JSON.stringify({ ok: true, environment: row.name, action: action.type }), summary: `Computer ${action.type} on ${row.name}`.slice(0, 120) };
    }
    throw new EnvError(400, `Unknown environment tool “${name}”.`);
  }
}

export function hostKeyFingerprint(knownHostsLine: string): string {
  const parts = knownHostsLine.trim().split(/\s+/);
  const key = parts.length >= 3 ? parts[2] : parts[1] ?? "";
  const blob = Buffer.from(key, "base64");
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}
