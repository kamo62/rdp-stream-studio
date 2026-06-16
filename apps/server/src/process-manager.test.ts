import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type {
  RdpConfig,
  StreamConfig,
  VncConfig,
} from "@rdp-stream-studio/shared";
import { StudioProcessManager } from "./process-manager";
import {
  createStreamRecoveryRecord,
  saveStreamRecoveryRecord,
} from "./stream-recovery";

const rdp: RdpConfig = {
  type: "rdp",
  host: "20.1.2.3",
  port: 3389,
  username: "kamo",
  password: "rdp-password",
  width: 1920,
  height: 1080,
  ignoreCertificate: true,
};

const vnc: VncConfig = {
  type: "vnc",
  host: "192.168.0.60",
  port: 5900,
  password: "vnc-password",
  width: 1920,
  height: 1080,
  shared: true,
  viewOnly: false,
};

const stream: StreamConfig = {
  platform: "youtube",
  ingestUrl: "rtmp://a.rtmp.youtube.com/live2",
  streamKey: "secret-key",
  resolution: { width: 1920, height: 1080 },
  fps: 30,
  videoBitrateKbps: 6000,
  audioBitrateKbps: 128,
  keyframeSeconds: 2,
};

function createFakeRuntime(): { dir: string; binDir: string } {
  const dir = mkdtempSync(join(tmpdir(), "rdp-process-manager-"));
  const binDir = join(dir, "bin");
  mkdirSync(binDir);

  const script = `#!/bin/sh
exit 0
`;
  const vncpasswdPath = join(binDir, "vncpasswd");
  writeFileSync(
    vncpasswdPath,
    `#!/bin/sh
cat >/dev/null
printf 'encoded-vnc-password'
`,
  );
  chmodSync(vncpasswdPath, 0o755);

  for (const command of ["xfreerdp3", "ffmpeg", "xtigervncviewer"]) {
    const path = join(binDir, command);
    writeFileSync(path, script);
    chmodSync(path, 0o755);
  }

  return { dir, binDir };
}

describe("StudioProcessManager", () => {
  test("serializes overlapping stream starts so only one ffmpeg process is launched", async () => {
    const runtime = createFakeRuntime();
    const oldPath = process.env.PATH;
    process.env.PATH = `${runtime.binDir}:${oldPath ?? ""}`;
    const manager = new StudioProcessManager({
      musicCacheDir: runtime.dir,
      autoRestartStream: false,
      autoRestartRdpWarmupMs: 0,
    });

    try {
      await manager.connect(rdp);
      await Promise.all([
        manager.startStream(stream, { kind: "none" }),
        manager.startStream(stream, { kind: "none" }),
      ]);

      expect(
        manager
          .getState()
          .logs.filter((line) => line.includes("Starting ffmpeg:")),
      ).toHaveLength(1);
    } finally {
      await manager.disconnect().catch(() => undefined);
      process.env.PATH = oldPath;
      rmSync(runtime.dir, { recursive: true, force: true });
    }
  });

  test("connects and disconnects a VNC source without logging the VNC password", async () => {
    const runtime = createFakeRuntime();
    const oldPath = process.env.PATH;
    process.env.PATH = `${runtime.binDir}:${oldPath ?? ""}`;
    const manager = new StudioProcessManager({
      musicCacheDir: runtime.dir,
      autoRestartStream: false,
      autoRestartRdpWarmupMs: 0,
    });

    try {
      const connected = await manager.connect(vnc);

      expect(connected.rdp).toBe("connected");
      expect(connected.source).toBe("connected");
      expect(connected.sourceType).toBe("vnc");
      expect(connected.logs.join("\n")).toContain("xtigervncviewer");
      expect(connected.logs.join("\n")).not.toContain("vnc-password");

      const disconnected = await manager.disconnect();
      expect(disconnected.rdp).toBe("idle");
      expect(disconnected.source).toBe("idle");
    } finally {
      await manager.disconnect().catch(() => undefined);
      process.env.PATH = oldPath;
      rmSync(runtime.dir, { recursive: true, force: true });
    }
  });

  test("restarts a saved VNC stream", async () => {
    const runtime = createFakeRuntime();
    const oldPath = process.env.PATH;
    process.env.PATH = `${runtime.binDir}:${oldPath ?? ""}`;
    saveStreamRecoveryRecord(
      runtime.dir,
      createStreamRecoveryRecord({
        status: "interrupted",
        stream,
        musicSource: { kind: "none", volume: 0.3 },
        source: vnc,
      }),
    );
    const manager = new StudioProcessManager({
      musicCacheDir: runtime.dir,
      autoRestartStream: false,
      autoRestartRdpWarmupMs: 0,
    });

    try {
      await manager.restartLastStream();

      const logs = manager.getState().logs.join("\n");
      expect(logs).toContain("Reconnecting saved VNC source 192.168.0.60:5900.");
      expect(logs).toContain("Starting xtigervncviewer:");
      expect(logs).toContain("Starting ffmpeg:");
    } finally {
      await manager.disconnect().catch(() => undefined);
      process.env.PATH = oldPath;
      rmSync(runtime.dir, { recursive: true, force: true });
    }
  });
});
