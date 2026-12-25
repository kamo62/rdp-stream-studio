import { spawn as spawnManaged, type Subprocess } from "bun";
import { spawn as spawnChildProcess } from "node:child_process";
import { chmod, mkdir, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  buildSafeStreamDestination,
  parseMusicSource,
  parseRemoteSourceConfig,
  parseStreamConfig,
  redactSecrets,
  type MusicSource,
  type RemoteSourceConfig,
  type SessionState,
  type StreamConfig,
  type VncConfig,
} from "@rdp-stream-studio/shared";
import {
  buildFfmpegArgs,
  buildFreeRdpArgs,
  buildTigerVncArgs,
} from "./command-builder";
import { resolveMusicSource } from "./music-source";
import {
  createStreamRecoveryRecord,
  loadStreamRecoveryRecord,
  saveStreamRecoveryRecord,
  toLastStreamSummary,
  updateStreamRecoveryStatus,
  type StreamRecoveryRecord,
  type StreamRecoveryStatus,
} from "./stream-recovery";

type ManagedProcess = {
  name: string;
  process: Subprocess;
  secrets: string[];
  cleanupPaths?: string[];
  intentionalStop?: boolean;
};

type StudioProcessManagerOptions = {
  musicCacheDir?: string;
  autoRestartStream?: boolean;
  autoRestartMaxAttempts?: number;
  autoRestartInitialDelayMs?: number;
  autoRestartMaxDelayMs?: number;
  autoRestartStartupDelayMs?: number;
  autoRestartRdpWarmupMs?: number;
  autoRestartStableAfterMs?: number;
};

function readBooleanEnv(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (!value) {
    return fallback;
  }
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function readNumberEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function encodeVncPassword(password: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawnChildProcess("vncpasswd", ["-f"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout));
        return;
      }

      reject(
        new Error(
          `vncpasswd failed with code ${code}: ${Buffer.concat(stderr).toString("utf8").trim()}`,
        ),
      );
    });
    child.stdin.end(`${password}\n`);
  });
}

export function isX11Enabled(): boolean {
  const display = process.env.X11_SOURCE_DISPLAY;
  return !!display && /^:(0|[1-9][0-9]*)$/.test(display) &&
    display !== (process.env.DISPLAY_ID ?? ":99").split(".")[0] &&
    !!process.env.X11_SOURCE_AUTHORITY?.startsWith("/");
}

export class StudioProcessManager {
  private readonly display = process.env.DISPLAY_ID ?? ":99";
  private readonly pulseSource =
    process.env.PULSE_SOURCE ?? "rdp_stream.monitor";
  private readonly musicCacheDir: string;
  private readonly autoRestartStream: boolean;
  private readonly autoRestartMaxAttempts: number;
  private readonly autoRestartInitialDelayMs: number;
  private readonly autoRestartMaxDelayMs: number;
  private readonly autoRestartStartupDelayMs: number;
  private readonly autoRestartRdpWarmupMs: number;
  private readonly autoRestartStableAfterMs: number;
  private readonly logs: string[] = [];
  private readonly processes = new Map<string, ManagedProcess>();
  private readonly intentionallyStoppedProcesses = new WeakSet<Subprocess>();
  private autoRestartTimer?: ReturnType<typeof setTimeout>;
  private streamStableTimer?: ReturnType<typeof setTimeout>;
  private streamStartPromise?: Promise<SessionState>;
  private autoRestartAttempts = 0;
  private sourceConfig?: RemoteSourceConfig;
  private streamConfig?: StreamConfig;
  private lastStreamRecord?: StreamRecoveryRecord;
  private rdpState: SessionState["rdp"] = "idle";
  private streamState: SessionState["stream"] = "idle";

  constructor(options: StudioProcessManagerOptions = {}) {
    this.musicCacheDir =
      options.musicCacheDir ??
      process.env.MUSIC_UPLOAD_DIR ??
      "/tmp/rdp-stream-studio";
    this.autoRestartStream =
      options.autoRestartStream ??
      readBooleanEnv("AUTO_RESTART_STREAM", true);
    this.autoRestartMaxAttempts =
      options.autoRestartMaxAttempts ??
      readNumberEnv("AUTO_RESTART_MAX_ATTEMPTS", 12);
    this.autoRestartInitialDelayMs =
      options.autoRestartInitialDelayMs ??
      readNumberEnv("AUTO_RESTART_INITIAL_DELAY_MS", 5_000);
    this.autoRestartMaxDelayMs =
      options.autoRestartMaxDelayMs ??
      readNumberEnv("AUTO_RESTART_MAX_DELAY_MS", 60_000);
    this.autoRestartStartupDelayMs =
      options.autoRestartStartupDelayMs ??
      readNumberEnv("AUTO_RESTART_STARTUP_DELAY_MS", 15_000);
    this.autoRestartRdpWarmupMs =
      options.autoRestartRdpWarmupMs ??
      readNumberEnv("AUTO_RESTART_RDP_WARMUP_MS", 8_000);
    this.autoRestartStableAfterMs =
      options.autoRestartStableAfterMs ??
      readNumberEnv("AUTO_RESTART_STABLE_AFTER_MS", 60_000);
    this.lastStreamRecord = loadStreamRecoveryRecord(this.musicCacheDir);
    if (this.lastStreamRecord?.status === "active") {
      this.updateLastStreamRecord("interrupted", "App restarted while stream was active.");
      if (this.lastStreamRecord) {
        this.log(
          `Recovered interrupted stream details for ${this.lastStreamRecord.safeDestination}.`,
        );
      }
      this.scheduleAutoRestart("App restarted while stream was active.", {
        delayMs: this.autoRestartStartupDelayMs,
      });
    }
  }

  getState(fullLogs = true): SessionState {
    return {
      rdp: this.rdpState,
      source: this.rdpState,
      sourceType: this.sourceConfig?.type ?? this.lastStreamRecord?.source?.type,
      stream: this.streamState,
      safeDestination: this.streamState !== "idle" && this.streamConfig
        ? buildSafeStreamDestination(this.streamConfig)
        : undefined,
      lastStream: toLastStreamSummary(this.lastStreamRecord),
      logs: this.logs.slice(fullLogs ? -200 : -1),
    };
  }

  async connect(input: unknown): Promise<SessionState> {
    const config = parseRemoteSourceConfig(input);
    if (this.rdpState === "connecting" || this.streamStartPromise ||
        this.streamState === "starting" || this.streamState === "live") {
      throw new Error("Stop the active session before changing sources.");
    }
    if (config.type === "x11" && !isX11Enabled()) {
      throw new Error("Local X11 capture is not configured.");
    }
    this.resetAutoRestartBudget();
    this.clearStreamStableTimer();
    this.sourceConfig = config;
    this.rdpState = "connecting";
    if (this.streamState === "failed") {
      this.streamState = "idle";
    }
    this.log(`Starting virtual ${config.type.toUpperCase()} source.`);

    await this.stopProcess("remote-source", { intentional: true });
    await this.openSource(config);
    return this.getState();
  }

  async disconnect(): Promise<SessionState> {
    this.clearAutoRestartTimer();
    await this.stopStream();
    await this.stopProcess("remote-source", { intentional: true });
    this.sourceConfig = undefined;
    this.rdpState = "idle";
    this.log("Remote source stopped.");
    return this.getState();
  }

  async startStream(
    input: unknown,
    musicSource?: unknown,
    options: { autoRestart?: boolean } = {},
  ): Promise<SessionState> {
    if (this.streamStartPromise) {
      this.log("Stream start already in progress; joining existing start.");
      return this.streamStartPromise;
    }

    const startPromise = this.startStreamNow(input, musicSource, options);
    this.streamStartPromise = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this.streamStartPromise === startPromise) {
        this.streamStartPromise = undefined;
      }
    }
  }

  private async startStreamNow(
    input: unknown,
    musicSource?: unknown,
    options: { autoRestart?: boolean } = {},
  ): Promise<SessionState> {
    const source = this.sourceConfig;
    if (!source || this.rdpState !== "connected") {
      throw new Error("Connect to a remote source before starting the stream.");
    }

    if (!options.autoRestart) {
      this.clearAutoRestartTimer();
      this.autoRestartAttempts = 0;
    }
    this.clearStreamStableTimer();

    const stream = parseStreamConfig(input);
    const parsedMusicSource = parseMusicSource(musicSource);
    const musicInput = await resolveMusicSource(
      parsedMusicSource,
      this.musicCacheDir,
    );
    if (source !== this.sourceConfig || this.rdpState !== "connected") {
      throw new Error("Source disconnected during stream setup.");
    }
    this.streamConfig = stream;
    this.streamState = "starting";
    await this.stopProcess("ffmpeg", { intentional: true });
    if (source !== this.sourceConfig || this.rdpState !== "connected" ||
        (source.type === "x11" && !this.processes.has("remote-source"))) {
      this.streamState = "failed";
      throw new Error("Source disconnected before encoder startup.");
    }
    this.rememberStream("active", stream, parsedMusicSource, source);

    const args = buildFfmpegArgs({
      display: this.display,
      pulseSource: this.pulseSource,
      audioMode: source.type === "rdp" ? "pulse" : "music-or-silence",
      musicInput,
      mirror: source.type === "x11",
      captureResolution: source.type === "x11" ? {
        width: Number(process.env.RDP_WIDTH || 1920),
        height: Number(process.env.RDP_HEIGHT || 1080),
      } : source,
      stream,
    });
    this.startProcess(
      "ffmpeg",
      "ffmpeg",
      ["ffmpeg", ...args],
      [stream.streamKey, ...(musicInput?.secrets ?? [])],
    );
    this.streamState = "live";
    this.scheduleStreamStableReset();
    this.log(`Streaming to ${buildSafeStreamDestination(stream)}.`);
    if (musicInput?.attribution) {
      this.log(musicInput.attribution);
    }
    return this.getState();
  }

  async restartLastStream(
    options: { autoRestart?: boolean } = {},
  ): Promise<SessionState> {
    if (!this.lastStreamRecord || this.lastStreamRecord.status === "stopped") {
      throw new Error("No saved stream details are available to restart.");
    }

    if (!options.autoRestart) {
      this.resetAutoRestartBudget();
      this.clearStreamStableTimer();
    }

    const saved = this.lastStreamRecord.source;
    if (saved?.type === "x11" && this.rdpState !== "connected") {
      throw new Error("Preview the saved X11 source before restarting.");
    }
    if (this.rdpState === "connecting" || (this.rdpState === "connected" &&
        (saved?.type === "x11" || this.sourceConfig?.type === "x11") &&
        (saved?.type !== "x11" || this.sourceConfig?.type !== "x11" ||
         saved.mode !== this.sourceConfig.mode))) {
      throw new Error("Reconnect the saved source and capture mode before restarting.");
    }
    if (this.rdpState !== "connected") {
      const source = this.lastStreamRecord.source ?? this.sourceConfig;
      if (!source) {
        throw new Error("Saved stream cannot restart automatically without saved source details.");
      }

      this.sourceConfig = source;
      this.rdpState = "connecting";
      this.log(
        `Reconnecting saved ${source.type.toUpperCase()} source ${source.type === "x11" ? source.mode : `${source.host}:${source.port}`}.`,
      );
      await this.stopProcess("remote-source", { intentional: true });
      await this.openSource(source);
      await delay(this.autoRestartRdpWarmupMs);
      if (this.getState().source !== "connected" || this.sourceConfig !== source) {
        throw new Error("Saved remote source failed to reconnect.");
      }
    }

    this.log(`Restarting saved stream ${this.lastStreamRecord.safeDestination}.`);
    return this.startStream(
      this.lastStreamRecord.stream,
      this.lastStreamRecord.musicSource,
      options,
    );
  }

  async stopStream(): Promise<SessionState> {
    this.clearAutoRestartTimer();
    this.clearStreamStableTimer();
    const hadSavedStream = Boolean(
      this.lastStreamRecord && this.lastStreamRecord.status !== "stopped",
    );
    await this.stopProcess("ffmpeg", { intentional: true });
    this.streamState = "idle";
    if (hadSavedStream) {
      this.updateLastStreamRecord("stopped", "User stopped the stream.");
    }
    this.log("Stream stopped.");
    return this.getState();
  }

  appendLog(message: string): void {
    this.log(message);
  }

  private async createVncPasswordFile(config: VncConfig): Promise<string | undefined> {
    if (!config.password) {
      return undefined;
    }

    const dir = join(this.musicCacheDir, "vnc");
    const path = join(dir, `${randomUUID()}.passwd`);
    await mkdir(dir, { recursive: true });
    const encodedPassword = await encodeVncPassword(config.password);
    await writeFile(path, encodedPassword, { mode: 0o600 });
    await chmod(path, 0o600);
    return path;
  }

  private async openSource(config: RemoteSourceConfig): Promise<void> {
    if (this.sourceConfig !== config) throw new Error("Source connection cancelled.");
    this.rdpState = "connecting";
    try {
      await this.startRemoteSource(config);
      if (this.sourceConfig !== config) throw new Error("Source connection cancelled.");
      this.rdpState = "connected";
    } catch (error) {
      if (this.sourceConfig === config) this.rdpState = "failed";
      throw error;
    }
  }

  private async startRemoteSource(config: RemoteSourceConfig): Promise<void> {
    if (config.type === "x11") {
      if (!isX11Enabled()) throw new Error("Local X11 capture is not configured.");
      const child = this.startProcess("remote-source", "x11-mirror", ["x11-mirror", config.mode], []);
      const reader = child.stdout.getReader();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const frame = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error("X11 capture timed out.")), 10000);
          }),
        ]);
        if (new TextDecoder().decode(frame.value).trim() !== "READY" ||
            this.processes.get("remote-source")?.process !== child || child.exitCode !== null) {
          throw new Error("X11 capture failed. Check the display, authorisation and MT5 window.");
        }
      } catch (error) {
        if (this.processes.get("remote-source")?.process === child) {
          await this.stopProcess("remote-source", { intentional: true });
        }
        throw error;
      } finally {
        clearTimeout(timeout);
        reader.releaseLock();
      }
      return;
    }
    if (config.type === "rdp") {
      this.startProcess(
        "remote-source",
        "xfreerdp",
        ["xfreerdp3", ...buildFreeRdpArgs(config)],
        [config.password],
      );
      return;
    }

    const passwordFile = await this.createVncPasswordFile(config);
    this.startProcess(
      "remote-source",
      "xtigervncviewer",
      [
        "xtigervncviewer",
        ...buildTigerVncArgs(config, {
          display: this.display,
          passwordFile,
        }),
      ],
      [config.password ?? ""],
      passwordFile ? [passwordFile] : [],
    );
  }

  private startProcess(
    key: string,
    displayName: string,
    command: string[],
    secrets: string[],
    cleanupPaths: string[] = [],
  ) {
    const [cmd, ...args] = command;
    if (!cmd) {
      throw new Error("Cannot start an empty command.");
    }

    this.log(`Starting ${displayName}: ${redactSecrets(command.join(" "), secrets)}`);
    const child = spawnManaged({
      cmd: [cmd, ...args],
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        DISPLAY: this.display,
        PULSE_SERVER: process.env.PULSE_SERVER ?? "unix:/tmp/pulse/native",
      },
    });

    this.processes.set(key, {
      name: displayName,
      process: child,
      secrets,
      cleanupPaths,
    });
    if (displayName !== "x11-mirror") this.captureOutput(displayName, child.stdout, secrets);
    this.captureOutput(displayName, child.stderr, secrets);

    void child.exited.then((code) => {
      const managed = this.processes.get(key);
      if (managed?.process !== child) {
        this.log(`${displayName} exited with code ${code} for a stale process.`);
        this.cleanupManagedProcess({
          name: displayName,
          process: child,
          secrets,
          cleanupPaths,
        });
        return;
      }
      const intentionalStop =
        managed.intentionalStop ?? this.intentionallyStoppedProcesses.has(child);
      this.log(`${displayName} exited with code ${code}.`);
      this.processes.delete(key);
      this.cleanupManagedProcess(managed);
      if (key === "remote-source" && this.rdpState !== "idle") {
        this.rdpState = code === 0 ? "idle" : "failed";
        if (!intentionalStop && this.streamState !== "idle") {
          this.handleUnexpectedSourceExit(code);
        }
      }
      if (key === "ffmpeg" && this.streamState !== "idle" && !intentionalStop) {
        this.handleUnexpectedFfmpegExit(code);
      }
    });
    return child;
  }

  private cleanupManagedProcess(managed: ManagedProcess): void {
    for (const path of managed.cleanupPaths ?? []) {
      void unlink(path).catch(() => undefined);
    }
  }

  private async stopProcess(
    name: string,
    options: { intentional?: boolean } = {},
  ): Promise<void> {
    const managed = this.processes.get(name);
    if (!managed) {
      return;
    }

    managed.intentionalStop = options.intentional ?? false;
    if (managed.intentionalStop) {
      this.intentionallyStoppedProcesses.add(managed.process);
    }
    managed.process.kill();
    await managed.process.exited.catch(() => undefined);
    this.cleanupManagedProcess(managed);
    if (this.processes.get(name) === managed) this.processes.delete(name);
  }

  private captureOutput(
    name: string,
    stream: ReadableStream<Uint8Array>,
    secrets: string[],
  ): void {
    void (async () => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        this.log(`${name}: ${redactSecrets(decoder.decode(value), secrets)}`);
      }
    })();
  }

  private log(message: string): void {
    const line = `[${new Date().toISOString()}] ${message.trim()}`;
    this.logs.push(line);
    if (this.logs.length > 500) {
      this.logs.shift();
    }
  }

  private rememberStream(
    status: StreamRecoveryStatus,
    stream: StreamConfig,
    musicSource: MusicSource,
    source: RemoteSourceConfig,
  ): void {
    this.lastStreamRecord = createStreamRecoveryRecord({
      status,
      stream,
      musicSource,
      source,
    });
    this.saveLastStreamRecord();
  }

  private updateLastStreamRecord(
    status: StreamRecoveryStatus,
    reason: string,
  ): void {
    if (!this.lastStreamRecord) {
      return;
    }

    this.lastStreamRecord = updateStreamRecoveryStatus(this.lastStreamRecord, {
      status,
      reason,
    });
    this.saveLastStreamRecord();
  }

  private saveLastStreamRecord(): void {
    if (!this.lastStreamRecord) {
      return;
    }

    try {
      saveStreamRecoveryRecord(this.musicCacheDir, this.lastStreamRecord);
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      this.log(`Failed to save stream recovery details: ${message}`);
    }
  }

  private handleUnexpectedFfmpegExit(code: number | null): void {
    this.clearStreamStableTimer();
    this.streamState = "failed";
    const reason = `ffmpeg exited unexpectedly with code ${code}.`;
    this.updateLastStreamRecord("interrupted", reason);
    if (this.lastStreamRecord) {
      this.log(
        `Saved interrupted stream details for ${this.lastStreamRecord.safeDestination}.`,
      );
    }
    this.scheduleAutoRestart(reason);
  }

  private handleUnexpectedSourceExit(code: number | null): void {
    this.clearStreamStableTimer();
    const sourceName = this.sourceConfig?.type.toUpperCase() ?? "remote source";
    const reason = `${sourceName} exited unexpectedly with code ${code}.`;
    this.streamState = "failed";
    this.updateLastStreamRecord("interrupted", reason);
    this.log("Stopping stream because the remote source disconnected.");
    void this.stopProcess("ffmpeg", { intentional: true });
    this.scheduleAutoRestart(reason);
  }

  private scheduleAutoRestart(
    reason: string,
    options: { delayMs?: number } = {},
  ): void {
    if (!this.autoRestartStream) {
      this.log("Auto-restart skipped because AUTO_RESTART_STREAM is disabled.");
      return;
    }
    if (!this.lastStreamRecord || this.lastStreamRecord.status === "stopped") {
      return;
    }
    if (!this.lastStreamRecord.source && !this.sourceConfig) {
      this.log("Auto-restart skipped because no saved source details are available.");
      return;
    }
    if (this.lastStreamRecord.source?.type === "x11" && this.rdpState !== "connected") {
      this.log("Preview the X11 source again before restarting the stream.");
      return;
    }
    if (this.autoRestartTimer) {
      return;
    }
    if (this.autoRestartAttempts >= this.autoRestartMaxAttempts) {
      this.log(
        `Auto-restart gave up after ${this.autoRestartMaxAttempts} attempts.`,
      );
      return;
    }

    this.autoRestartAttempts += 1;
    const retryDelay =
      options.delayMs ??
      Math.min(
        this.autoRestartInitialDelayMs * 2 ** (this.autoRestartAttempts - 1),
        this.autoRestartMaxDelayMs,
      );
    this.log(
      `Auto-restart scheduled in ${Math.round(retryDelay / 1000)}s after ${reason} ` +
        `(attempt ${this.autoRestartAttempts}/${this.autoRestartMaxAttempts}).`,
    );
    this.autoRestartTimer = setTimeout(() => {
      this.autoRestartTimer = undefined;
      void this.performAutoRestart();
    }, retryDelay);
  }

  private async performAutoRestart(): Promise<void> {
    if (!this.lastStreamRecord || this.lastStreamRecord.status === "stopped") {
      return;
    }

    try {
      this.log("Auto-restart attempting saved stream.");
      await this.restartLastStream({ autoRestart: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      this.streamState = "failed";
      this.updateLastStreamRecord("interrupted", `Auto-restart failed: ${message}`);
      this.log(`Auto-restart failed: ${message}`);
      this.scheduleAutoRestart(message);
    }
  }

  private scheduleStreamStableReset(): void {
    this.clearStreamStableTimer();
    if (this.autoRestartStableAfterMs === 0) {
      return;
    }

    this.streamStableTimer = setTimeout(() => {
      if (this.streamState === "live") {
        this.autoRestartAttempts = 0;
        this.log("Stream stayed live; auto-restart retry budget reset.");
      }
      this.streamStableTimer = undefined;
    }, this.autoRestartStableAfterMs);
  }

  private clearAutoRestartTimer(): void {
    if (this.autoRestartTimer) {
      clearTimeout(this.autoRestartTimer);
      this.autoRestartTimer = undefined;
    }
  }

  private resetAutoRestartBudget(): void {
    this.clearAutoRestartTimer();
    this.autoRestartAttempts = 0;
  }

  private clearStreamStableTimer(): void {
    if (this.streamStableTimer) {
      clearTimeout(this.streamStableTimer);
      this.streamStableTimer = undefined;
    }
  }
}
