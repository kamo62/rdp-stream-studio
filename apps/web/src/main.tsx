import {
  ChevronDown,
  Clipboard,
  Eye,
  EyeOff,
  Loader2,
  Radio,
  RefreshCcw,
  SatelliteDish,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  ChangeEvent,
  FormEvent,
  ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

type StudioState = {
  rdp: "idle" | "connecting" | "connected" | "failed";
  source?: "idle" | "connecting" | "connected" | "failed";
  sourceType?: SourceType;
  stream: "idle" | "starting" | "live" | "failed";
  safeDestination?: string;
  lastStream?: {
    status: "active" | "interrupted";
    safeDestination: string;
    platform: StreamPlatform;
    ingestUrl: string;
    resolution: { width: number; height: number };
    fps: number;
    videoBitrateKbps: number;
    audioBitrateKbps: number;
    keyframeSeconds: number;
    musicSourceKind: MusicSourceMode;
    sourceType?: SourceType;
    updatedAt: string;
    reason?: string;
    canRestart: boolean;
  };
  logs: string[];
};

type RuntimeConfig = {
  x11Enabled?: boolean;
  noVncUrl: string;
  sourceDefaults: {
    rdp: {
      host: string;
      port: number;
      domain: string;
      username: string;
      width: number;
      height: number;
    };
    vnc: {
      host: string;
      port: number;
      width: number;
      height: number;
      shared: boolean;
      viewOnly: boolean;
    };
  };
};

type SourceType = "rdp" | "vnc" | "x11";
type X11Mode = "window" | "desktop";

type RdpFormState = {
  host: string;
  port: string;
  domain: string;
  username: string;
  password: string;
  width: string;
  height: string;
};

type VncFormState = {
  host: string;
  port: string;
  password: string;
  width: string;
  height: string;
  shared: boolean;
  viewOnly: boolean;
};

type SourceFormState = {
  type: SourceType;
  rdp: RdpFormState;
  vnc: VncFormState;
  x11: { mode: X11Mode };
};

type StreamPlatform = "youtube" | "twitch" | "generic";
type MusicSourceMode = "url" | "uploaded" | "none";
type StreamResolutionProfile = "1080p" | "720p";

type StreamFormState = {
  platform: StreamPlatform;
  ingestUrl: string;
  streamKey: string;
  resolutionProfile: StreamResolutionProfile;
  videoBitrateKbps: string;
  musicSourceMode: MusicSourceMode;
  musicUrl: string;
};

type PendingAction =
  | "connect"
  | "disconnect"
  | "startStream"
  | "restartStream"
  | "stopStream"
  | "uploadMusic";

type ModalMode = "rdp" | "stream";

type LogLine = {
  raw: string;
  time: string;
  source: string;
  severity: "error" | "warn" | "success" | "info";
  message: string;
};

const emptyState: StudioState = { rdp: "idle", stream: "idle", logs: [] };
const fallbackNoVncUrl =
  "/preview/vnc.html?autoconnect=1&resize=scale&path=/preview/websockify";
const defaultRdpForm: RdpFormState = {
  host: "",
  port: "3389",
  domain: "",
  username: "",
  password: "",
  width: "1920",
  height: "1080",
};
const defaultVncForm: VncFormState = {
  host: "",
  port: "5900",
  password: "",
  width: "1920",
  height: "1080",
  shared: true,
  viewOnly: false,
};
const defaultSourceForm: SourceFormState = {
  type: "rdp",
  rdp: defaultRdpForm,
  vnc: defaultVncForm,
  x11: { mode: "window" },
};
const platformIngestUrls: Record<StreamPlatform, string> = {
  youtube: "rtmp://a.rtmp.youtube.com/live2",
  twitch: "rtmp://live.twitch.tv/app",
  generic: "",
};
const streamProfiles: Record<
  StreamResolutionProfile,
  {
    label: string;
    width: number;
    height: number;
    bitrateKbps: string;
  }
> = {
  "1080p": {
    label: "1080p30 · more detail",
    width: 1920,
    height: 1080,
    bitrateKbps: "6000",
  },
  "720p": {
    label: "720p30 · lower CPU",
    width: 1280,
    height: 720,
    bitrateKbps: "3500",
  },
};
const defaultMusicUrl = "https://www.youtube.com/watch?v=CBSlu_VMS9U";
const defaultStreamForm: StreamFormState = {
  platform: "youtube",
  ingestUrl: platformIngestUrls.youtube,
  streamKey: "",
  resolutionProfile: "1080p",
  videoBitrateKbps: "6000",
  musicSourceMode: "none",
  musicUrl: defaultMusicUrl,
};
const sourceFormStorageKey = "rdp-stream-studio:source-form";
const legacyRdpFormStorageKey = "rdp-stream-studio:rdp-form";
const streamFormStorageKey = "rdp-stream-studio:stream-form";

function readStoredForm<T>(
  key: string,
  fallback: T,
): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) {
      return fallback;
    }

    const parsed = JSON.parse(raw) as Partial<T>;
    return mergeFormDefaults(fallback, parsed);
  } catch {
    return fallback;
  }
}

function mergeFormDefaults<T>(fallback: T, parsed: Partial<T>): T {
  if (
    typeof fallback !== "object" ||
    fallback === null ||
    typeof parsed !== "object" ||
    parsed === null
  ) {
    return fallback;
  }

  const merged: Record<string, unknown> = { ...(fallback as Record<string, unknown>) };
  for (const [key, value] of Object.entries(parsed)) {
    const fallbackValue = merged[key];
    merged[key] =
      typeof fallbackValue === "object" &&
      fallbackValue !== null &&
      typeof value === "object" &&
      value !== null
        ? mergeFormDefaults(fallbackValue, value as Record<string, unknown>)
        : value;
  }
  return merged as T;
}

function stringifySourceDefaults<T extends Record<string, string | number | boolean>>(
  defaults: T,
): { [K in keyof T]: T[K] extends number ? string : T[K] } {
  return Object.fromEntries(
    Object.entries(defaults).map(([key, value]) => [
      key,
      typeof value === "number" ? String(value) : value,
    ]),
  ) as { [K in keyof T]: T[K] extends number ? string : T[K] };
}

async function postJson<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = (await response.json()) as unknown;
  if (
    !response.ok &&
    typeof data === "object" &&
    data !== null &&
    "error" in data &&
    typeof data.error === "string"
  ) {
    throw new Error(data.error);
  }
  return data as T;
}

function sourceStatusLabel(status: StudioState["rdp"], sourceType?: SourceType): string {
  const prefix = sourceType ? sourceType.toUpperCase() : "SRC";
  const labels: Record<StudioState["rdp"], string> = {
    idle: `${prefix} · STANDBY`,
    connecting: `${prefix} · TUNING`,
    connected: `${prefix} · LINK`,
    failed: `${prefix} · FAULT`,
  };
  return labels[status];
}

function streamStatusLabel(status: StudioState["stream"]): string {
  const labels: Record<StudioState["stream"], string> = {
    idle: "STREAM · DOWN",
    starting: "STREAM · ARMING",
    live: "STREAM · ON-AIR",
    failed: "STREAM · FAULT",
  };
  return labels[status];
}

function parseLogLine(raw: string): LogLine {
  const match = raw.match(/^\[(?<iso>[^\]]+)]\s(?<message>.*)$/);
  const iso = match?.groups?.iso;
  const message = match?.groups?.message ?? raw;
  const lower = message.toLowerCase();
  const sourceMatch = message.match(
    /^(?<source>xfreerdp|xtigervncviewer|x11-mirror|ffmpeg|stream|rdp|vnc|source|request):?/i,
  );
  const source = sourceMatch?.groups?.source?.toLowerCase() ?? "sys";

  let severity: LogLine["severity"] = "info";
  if (lower.includes("error") || lower.includes("failed") || lower.includes("fault")) {
    severity = "error";
  } else if (lower.includes("warn")) {
    severity = "warn";
  } else if (lower.includes("connected") || lower.includes("streaming to")) {
    severity = "success";
  }

  return {
    raw,
    time: iso ? new Date(iso).toLocaleTimeString("en-GB") : "--:--:--",
    source,
    severity,
    message,
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function App() {
  const [state, setState] = useState<StudioState>(emptyState);
  const [error, setError] = useState<string>();
  const [musicPath, setMusicPath] = useState<string>();
  const [musicFile, setMusicFile] = useState<File>();
  const [pending, setPending] = useState<PendingAction>();
  const [modal, setModal] = useState<ModalMode>();
  const [showSourcePassword, setShowSourcePassword] = useState(false);
  const [showStreamKey, setShowStreamKey] = useState(false);
  const [customIngestUrl, setCustomIngestUrl] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [clearedLogCount, setClearedLogCount] = useState(0);
  const hadStoredSourceForm = useRef(
    Boolean(window.localStorage.getItem(sourceFormStorageKey)),
  );
  const [sourceForm, setSourceForm] = useState<SourceFormState>(() => {
    const sourceForm = readStoredForm(sourceFormStorageKey, defaultSourceForm);
    const legacyRdpForm = window.localStorage.getItem(legacyRdpFormStorageKey)
      ? readStoredForm(legacyRdpFormStorageKey, defaultRdpForm)
      : undefined;
    return legacyRdpForm
      ? { ...sourceForm, rdp: mergeFormDefaults(sourceForm.rdp, legacyRdpForm) }
      : sourceForm;
  });
  const [streamForm, setStreamForm] = useState<StreamFormState>(() =>
    readStoredForm(streamFormStorageKey, defaultStreamForm),
  );
  const [runtimeConfig, setRuntimeConfig] = useState<RuntimeConfig>({
    noVncUrl: fallbackNoVncUrl,
    sourceDefaults: {
      rdp: {
        host: "",
        port: 3389,
        domain: "",
        username: "",
        width: 1920,
        height: 1080,
      },
      vnc: {
        host: "",
        port: 5900,
        width: 1920,
        height: 1080,
        shared: true,
        viewOnly: false,
      },
    },
  });

  const visibleLogs = useMemo(
    () => state.logs.slice(clearedLogCount).map(parseLogLine),
    [clearedLogCount, state.logs],
  );
  const latestLog = logsOpen ? visibleLogs.at(-1) : state.logs.slice(-1).map(parseLogLine)[0];
  const isLive = state.stream === "live";
  const sourceStatus = state.source ?? state.rdp;
  const sourceType = state.sourceType ?? sourceForm.type;
  const x11Enabled = runtimeConfig.x11Enabled === true;

  useEffect(() => {
    void fetch("/api/runtime-config")
      .then((response) => response.json())
      .then((data: RuntimeConfig) => {
        setRuntimeConfig(data);
        if (!hadStoredSourceForm.current) {
          setSourceForm((current) => ({
            ...current,
            type: data.x11Enabled ? "x11" : current.type,
            rdp: {
              ...current.rdp,
              ...stringifySourceDefaults(data.sourceDefaults.rdp),
              password: current.rdp.password,
            },
            vnc: {
              ...current.vnc,
              ...stringifySourceDefaults(data.sourceDefaults.vnc),
              password: current.vnc.password,
            },
          }));
          hadStoredSourceForm.current = true;
        }
      })
      .catch(() => undefined);

  }, []);

  const [visible, setVisible] = useState(!document.hidden);
  useEffect(() => {
    const onVisibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (!visible || pending) return;
    const controller = new AbortController();
    let timer: number;
    async function poll() {
      try {
        const res = await fetch(logsOpen ? "/api/status" : "/api/status?logs=latest", {
          signal: controller.signal,
        });
        if (res.ok) setState(await res.json() as StudioState);
      } catch {
        // Retry transient failures on the next tick.
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(poll, 1500);
      }
    }
    void poll();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [visible, logsOpen, pending]);

  useEffect(() => {
    window.localStorage.setItem(sourceFormStorageKey, JSON.stringify(sourceForm));
  }, [sourceForm]);

  useEffect(() => {
    window.localStorage.setItem(
      streamFormStorageKey,
      JSON.stringify(streamForm),
    );
  }, [streamForm]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setModal(undefined);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  async function runAction(action: PendingAction, task: () => Promise<void>) {
    setError(undefined);
    setPending(action);
    try {
      await task();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Action failed");
    } finally {
      setPending(undefined);
    }
  }

  async function connect() {
    await runAction("connect", async () => {
      const body =
        sourceForm.type === "rdp"
          ? {
              type: "rdp",
              host: sourceForm.rdp.host,
              port: Number(sourceForm.rdp.port),
              username: sourceForm.rdp.username,
              password: sourceForm.rdp.password,
              domain: sourceForm.rdp.domain || undefined,
              width: Number(sourceForm.rdp.width),
              height: Number(sourceForm.rdp.height),
              ignoreCertificate: true,
            }
          : sourceForm.type === "vnc"
            ? {
                type: "vnc",
                host: sourceForm.vnc.host,
                port: Number(sourceForm.vnc.port),
                password: sourceForm.vnc.password || undefined,
                width: Number(sourceForm.vnc.width),
                height: Number(sourceForm.vnc.height),
                shared: sourceForm.vnc.shared,
                viewOnly: sourceForm.vnc.viewOnly,
              }
            : { type: "x11", mode: sourceForm.x11.mode };
      const next = await postJson<StudioState>("/api/sessions/connect", {
        ...body,
      });
      setState(next);
      setModal(undefined);
    });
  }

  async function disconnectSource() {
    await runAction("disconnect", async () => {
      const next = await postJson<StudioState>("/api/sessions/disconnect");
      setState(next);
    });
  }

  async function uploadSelectedMusic(): Promise<string | undefined> {
    if (!musicFile) {
      return musicPath;
    }

    const form = new FormData();
    form.append("file", musicFile);
    const response = await fetch("/api/music/upload", {
      method: "POST",
      body: form,
    });
    const data = (await response.json()) as { path?: string; error?: string };
    if (!response.ok) {
      throw new Error(data.error ?? "Music upload failed");
    }
    setMusicPath(data.path);
    return data.path;
  }

  async function startStream() {
    await runAction("startStream", async () => {
      const profile = streamProfiles[streamForm.resolutionProfile];
      const uploadedMusicPath =
        streamForm.musicSourceMode === "uploaded"
          ? await uploadSelectedMusic()
          : undefined;
      const musicSource =
        streamForm.musicSourceMode === "url" && streamForm.musicUrl.trim()
          ? {
              kind: "url",
              url: streamForm.musicUrl.trim(),
              volume: 0.3,
            }
          : streamForm.musicSourceMode === "uploaded" && uploadedMusicPath
            ? {
                kind: "uploaded",
                path: uploadedMusicPath,
                volume: 0.3,
              }
            : { kind: "none", volume: 0.3 };
      const next = await postJson<StudioState>("/api/stream/start", {
        musicSource,
        stream: {
          platform: streamForm.platform,
          ingestUrl: streamForm.ingestUrl,
          streamKey: streamForm.streamKey,
          resolution: { width: profile.width, height: profile.height },
          fps: 30,
          videoBitrateKbps: Number(streamForm.videoBitrateKbps),
          audioBitrateKbps: 128,
          keyframeSeconds: 2,
        },
      });
      setState(next);
      setModal(undefined);
    });
  }

  async function stopStream() {
    await runAction("stopStream", async () => {
      const next = await postJson<StudioState>("/api/stream/stop");
      setState(next);
    });
  }

  async function restartStream() {
    await runAction("restartStream", async () => {
      const next = await postJson<StudioState>("/api/stream/restart-last");
      setState(next);
    });
  }

  function connectFromForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void connect();
  }

  function startStreamFromForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void startStream();
  }

  function changePlatform(platform: StreamPlatform) {
    setStreamForm((current) => ({
      ...current,
      platform,
      ingestUrl: customIngestUrl ? current.ingestUrl : platformIngestUrls[platform],
    }));
  }

  function changeIngestUrl(value: string) {
    setCustomIngestUrl(value !== platformIngestUrls[streamForm.platform]);
    setStreamForm({ ...streamForm, ingestUrl: value });
  }

  function changeStreamProfile(profile: StreamResolutionProfile) {
    setStreamForm({
      ...streamForm,
      resolutionProfile: profile,
      videoBitrateKbps: streamProfiles[profile].bitrateKbps,
    });
  }

  function clearMusicFile() {
    setMusicFile(undefined);
    setMusicPath(undefined);
  }

  async function copyLogs() {
    await navigator.clipboard.writeText(visibleLogs.map((line) => line.raw).join("\n"));
  }

  return (
    <main className={`deckShell ${isLive ? "isLive" : ""}`}>
      <aside className="orientationStrip" aria-hidden="true">
        RDP-STREAM-STUDIO · v0.2.0 · TX-DECK
      </aside>

      <section className="studioFrame">
        <Topbar
          sourceStatus={sourceStatus}
          sourceType={sourceType}
          stream={state.stream}
        />

        {error ? (
          <div className="errorBox" role="alert">
            <span>FAULT</span>
            {error}
            <button type="button" onClick={() => setError(undefined)} aria-label="Dismiss error">
              <X size={15} />
            </button>
          </div>
        ) : null}

        <PreviewPane
          sourceStatus={sourceStatus}
          sourceType={state.sourceType}
          streamStatus={state.stream}
          noVncUrl={visible || sourceType !== "x11" ? runtimeConfig.noVncUrl : ""}
        />

        <TransportBar
          state={state}
          pending={pending}
          latestLog={latestLog}
          logsOpen={logsOpen}
          sourceStatus={sourceStatus}
          onStartSource={() => setModal("rdp")}
          onStopSource={() => void disconnectSource()}
          onStartStream={() => setModal("stream")}
          onRestartStream={() => void restartStream()}
          onStopStream={() => void stopStream()}
          onToggleLogs={() => setLogsOpen((open) => !open)}
        />

        <LogDrawer
          open={logsOpen}
          logs={visibleLogs}
          onCopy={() => void copyLogs()}
          onClear={() => setClearedLogCount(state.logs.length)}
        />
      </section>

      {modal === "rdp" ? (
        <Modal title="CH 01 — SOURCE LINK" onClose={() => setModal(undefined)}>
          <form className="moduleForm" onSubmit={connectFromForm}>
            <Field label="Source Type">
              <select
                name="sourceType"
                value={sourceForm.type}
                onChange={(event) =>
                  setSourceForm({
                    ...sourceForm,
                    type: event.currentTarget.value as SourceType,
                  })
                }
              >
                <option value="rdp">RDP</option>
                <option value="vnc">VNC</option>
                <option value="x11">MT5 direct (local X11)</option>
              </select>
            </Field>

            {sourceForm.type === "rdp" ? (
              <RdpSourceFields
                form={sourceForm.rdp}
                passwordVisible={showSourcePassword}
                onTogglePassword={() => setShowSourcePassword((visible) => !visible)}
                onChange={(rdp) => setSourceForm({ ...sourceForm, rdp })}
              />
            ) : sourceForm.type === "vnc" ? (
              <VncSourceFields
                form={sourceForm.vnc}
                passwordVisible={showSourcePassword}
                onTogglePassword={() => setShowSourcePassword((visible) => !visible)}
                onChange={(vnc) => setSourceForm({ ...sourceForm, vnc })}
              />
            ) : (
              <X11SourceFields
                mode={sourceForm.x11.mode}
                enabled={x11Enabled}
                onChange={(mode) => setSourceForm({ ...sourceForm, x11: { mode } })}
              />
            )}

            <div className="modalActions">
              <button type="button" className="ghostButton" onClick={() => setModal(undefined)}>
                Cancel
              </button>
              <button
                type="submit"
                className="primaryButton"
                disabled={
                  pending === "connect" || (sourceForm.type === "x11" && !x11Enabled)
                }
              >
                {pending === "connect" ? <Loader2 className="spin" size={17} /> : <SatelliteDish size={17} />}
                {pending === "connect" ? "Tuning Link" : `Connect ${sourceForm.type.toUpperCase()}`}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}

      {modal === "stream" ? (
        <Modal title="CH 02 — TRANSMIT" onClose={() => setModal(undefined)}>
          <form className="moduleForm" onSubmit={startStreamFromForm}>
            <Field label="Platform">
              <select
                name="platform"
                value={streamForm.platform}
                onChange={(event) =>
                  changePlatform(event.currentTarget.value as StreamPlatform)
                }
              >
                <option value="youtube">YouTube</option>
                <option value="twitch">Twitch</option>
                <option value="generic">Generic RTMP</option>
              </select>
            </Field>
            <Field label={`Ingest URL · ${customIngestUrl ? "custom" : "auto"}`}>
              <input
                name="ingestUrl"
                required
                value={streamForm.ingestUrl}
                onChange={(event) => changeIngestUrl(event.currentTarget.value)}
              />
            </Field>
            <Field label="Stream Key">
              <SecretInput
                name="streamKey"
                value={streamForm.streamKey}
                visible={showStreamKey}
                onToggle={() => setShowStreamKey((visible) => !visible)}
                onChange={(value) =>
                  setStreamForm({ ...streamForm, streamKey: value })
                }
              />
            </Field>
            <Field label="Output Profile">
              <select
                name="resolutionProfile"
                value={streamForm.resolutionProfile}
                onChange={(event) =>
                  changeStreamProfile(
                    event.currentTarget.value as StreamResolutionProfile,
                  )
                }
              >
                {Object.entries(streamProfiles).map(([value, profile]) => (
                  <option key={value} value={value}>
                    {profile.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Video Bitrate" unit="KBPS">
              <input
                name="videoBitrateKbps"
                type="number"
                min="1000"
                max="51000"
                value={streamForm.videoBitrateKbps}
                onChange={(event) =>
                  setStreamForm({
                    ...streamForm,
                    videoBitrateKbps: event.currentTarget.value,
                  })
                }
              />
            </Field>
            <Field label="Music Bed">
              <div className="musicBedControls">
                <select
                  name="musicSourceMode"
                  value={streamForm.musicSourceMode}
                  onChange={(event) =>
                    setStreamForm({
                      ...streamForm,
                      musicSourceMode: event.currentTarget.value as MusicSourceMode,
                    })
                  }
                >
                  <option value="url">YouTube URL</option>
                  <option value="uploaded">Upload audio</option>
                  <option value="none">Off</option>
                </select>
                {streamForm.musicSourceMode === "url" ? (
                  <>
                    <input
                      name="musicUrl"
                      type="url"
                      value={streamForm.musicUrl}
                      onChange={(event) =>
                        setStreamForm({
                          ...streamForm,
                          musicUrl: event.currentTarget.value,
                        })
                      }
                    />
                    <p className="hint">Music provided by Lofi Girl: youtube.com/@LofiGirl</p>
                  </>
                ) : null}
                {streamForm.musicSourceMode === "uploaded" ? (
                  <>
                    <input
                      name="file"
                      type="file"
                      accept="audio/*"
                      onChange={(event) =>
                        setMusicFile(event.currentTarget.files?.[0])
                      }
                    />
                    {musicFile ? (
                      <button
                        type="button"
                        className="fileChip"
                        onClick={clearMusicFile}
                      >
                        <ChevronDown size={14} />
                        {musicFile.name} · {formatBytes(musicFile.size)}
                        <X size={14} />
                      </button>
                    ) : (
                      <p className="hint">Optional background music loop.</p>
                    )}
                  </>
                ) : null}
                {streamForm.musicSourceMode === "none" ? (
                  <p className="hint">
                    No background music. RDP keeps its source audio; VNC and X11 stream silence.
                  </p>
                ) : null}
              </div>
            </Field>
            <div className="modalActions">
              <button type="button" className="ghostButton" onClick={() => setModal(undefined)}>
                Cancel
              </button>
              <button
                type="submit"
                className="primaryButton stream"
                disabled={pending === "startStream"}
              >
                {pending === "startStream" ? <Loader2 className="spin" size={17} /> : <Radio size={17} />}
                {pending === "startStream" ? "Arming Stream" : "Start Stream"}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
    </main>
  );
}

function Topbar({
  sourceStatus,
  sourceType,
  stream,
}: {
  sourceStatus: StudioState["rdp"];
  sourceType?: SourceType;
  stream: StudioState["stream"];
}) {
  return (
    <header className="topbar">
      <div>
        <p className="eyebrow">Docker remote capture</p>
        <h1>RDP Stream Studio</h1>
      </div>
      <div className="statusRack">
        <StatusLamp
          kind="rdp"
          state={sourceStatus}
          label={sourceStatusLabel(sourceStatus, sourceType)}
        />
        <StatusLamp kind="stream" state={stream} label={streamStatusLabel(stream)} />
      </div>
    </header>
  );
}

function StatusLamp({
  kind,
  state,
  label,
}: {
  kind: "rdp" | "stream";
  state: string;
  label: string;
}) {
  return (
    <span className={`statusLamp ${kind} ${state}`}>
      <span className="lampDot" />
      {label}
    </span>
  );
}

function PreviewPane({
  sourceStatus,
  sourceType,
  streamStatus,
  noVncUrl,
}: {
  sourceStatus: StudioState["rdp"];
  sourceType?: SourceType;
  streamStatus: StudioState["stream"];
  noVncUrl: string;
}) {
  const isMirror = sourceStatus === "connected" && sourceType === "x11";
  const previewUrl = new URL(noVncUrl, window.location.href);
  if (isMirror) previewUrl.searchParams.set("view_only", "true");

  return (
    <section className={`previewDeck ${isMirror ? "mirror" : ""}`}>
      {sourceStatus === "connected" && noVncUrl ? (
        <iframe
          title={isMirror ? "View-only MT5 mirror" : "Remote source control"}
          src={previewUrl.href}
        />
      ) : (
        <div className="emptyPreview">
          <div className="crtFrame">
            <span className="crtLabel">NO SIGNAL</span>
            <span className="scanline" />
            <span className="carrierPulse">■ ■ ■</span>
          </div>
          <ol className="signalReceipt">
            <li className={sourceStatus === "connecting" ? "active typing" : "active"}>
              <span>01</span>
              {sourceStatus === "connecting" ? "ESTABLISHING..." : "SELECT SOURCE"}
            </li>
            <li>
              <span>02</span>
              CONFIGURE RTMP DESTINATION
            </li>
            <li>
              <span>03</span>
              GO LIVE
            </li>
          </ol>
        </div>
      )}
      {isMirror ? (
        <p className="hint mirrorNote">
          View-only mirror. Use the Selkies desktop to control MT5.
        </p>
      ) : null}
      {streamStatus === "live" ? (
        <div className="liveBadge">
          <span />
          ON AIR
        </div>
      ) : null}
    </section>
  );
}

function TransportBar({
  state,
  pending,
  latestLog,
  logsOpen,
  sourceStatus,
  onStartSource,
  onStopSource,
  onStartStream,
  onRestartStream,
  onStopStream,
  onToggleLogs,
}: {
  state: StudioState;
  pending?: PendingAction;
  latestLog?: LogLine;
  logsOpen: boolean;
  sourceStatus: StudioState["rdp"];
  onStartSource: () => void;
  onStopSource: () => void;
  onStartStream: () => void;
  onRestartStream: () => void;
  onStopStream: () => void;
  onToggleLogs: () => void;
}) {
  const canStream = sourceStatus === "connected";
  const canRestartLast =
    state.stream !== "live" &&
    state.stream !== "starting" &&
    Boolean(state.lastStream?.canRestart);
  const visibleDestination = state.safeDestination ?? state.lastStream?.safeDestination;
  const visibleBitrate = state.lastStream
    ? `${state.lastStream.videoBitrateKbps} KBPS · ${state.lastStream.resolution.height}P${state.lastStream.fps}${
        state.stream === "live" ? "" : ` · SAVED ${state.lastStream.status.toUpperCase()}`
      }`
    : "6000 KBPS · 1080P30";

  return (
    <footer className="transport">
      <div className="buttonBank">
        {sourceStatus === "connected" ? (
          <button
            type="button"
            className="stopButton"
            disabled={pending === "disconnect"}
            onClick={onStopSource}
          >
            {pending === "disconnect" ? <Loader2 className="spin" size={17} /> : <Square size={17} />}
            Stop Source
          </button>
        ) : (
          <button type="button" className="primaryButton" onClick={onStartSource}>
            <SatelliteDish size={17} />
            Start Source
          </button>
        )}

        {state.stream === "live" || state.stream === "starting" ? (
          <button
            type="button"
            className="stopButton"
            disabled={pending === "stopStream"}
            onClick={onStopStream}
          >
            {pending === "stopStream" ? <Loader2 className="spin" size={17} /> : <Square size={17} />}
            Stop Stream
          </button>
        ) : (
          <button
            type="button"
            className="primaryButton stream"
            disabled={!canStream}
            onClick={onStartStream}
          >
            <Radio size={17} />
            Start Stream
          </button>
        )}
        {canRestartLast ? (
          <button
            type="button"
            className="ghostButton"
            disabled={pending === "restartStream"}
            onClick={onRestartStream}
          >
            {pending === "restartStream" ? <Loader2 className="spin" size={17} /> : <RefreshCcw size={17} />}
            Restart Saved
          </button>
        ) : null}
      </div>

      <div
        className={`destinationStrip ${state.stream === "live" ? "active" : ""} ${
          state.lastStream && state.stream !== "live" ? "saved" : ""
        }`}
      >
        <span className="txDot" />
        OUT →
        <strong>{visibleDestination ?? "NO ACTIVE RTMP DESTINATION"}</strong>
        <span>· {visibleBitrate}</span>
      </div>

      <button type="button" className="logToggle" onClick={onToggleLogs}>
        LOG {latestLog ? `· ${latestLog.source.toUpperCase()}` : "· STANDBY"}
        <ChevronDown className={logsOpen ? "up" : ""} size={16} />
      </button>
    </footer>
  );
}

function LogDrawer({
  open,
  logs,
  onCopy,
  onClear,
}: {
  open: boolean;
  logs: LogLine[];
  onCopy: () => void;
  onClear: () => void;
}) {
  const logEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      logEndRef.current?.scrollIntoView({ block: "end" });
    }
  }, [logs, open]);

  return (
    <section className={`logDrawer ${open ? "open" : ""}`} aria-label="Transmission logs">
      <div className="logHeader">
        <span>LOG ▮ {logs.length || 0} LINES</span>
        <div>
          <button type="button" onClick={onCopy} disabled={logs.length === 0}>
            <Clipboard size={14} /> Copy
          </button>
          <button type="button" onClick={onClear} disabled={logs.length === 0}>
            <Trash2 size={14} /> Clear
          </button>
        </div>
      </div>
      <div className="logLines">
        {logs.length ? (
          logs.map((line, index) => (
            <div className={`logLine ${line.severity}`} key={`${line.raw}-${index}`}>
              <span className="logTime">{line.time}</span>
              <span className="logSource">[{line.source}]</span>
              <span className="logMessage">{line.message}</span>
            </div>
          ))
        ) : (
          <div className="logEmpty">Waiting for carrier telemetry.</div>
        )}
        <div ref={logEndRef} />
      </div>
    </section>
  );
}

function Modal({
  title,
  children,
  onClose,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  return (
    <div className="modalOverlay" role="presentation" onMouseDown={onClose}>
      <section
        className="modalPanel"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modalHeader">
          <span>{title}</span>
          <button type="button" onClick={onClose} aria-label="Close modal">
            <X size={18} />
          </button>
        </header>
        {children}
      </section>
    </div>
  );
}

function RdpSourceFields({
  form,
  passwordVisible,
  onTogglePassword,
  onChange,
}: {
  form: RdpFormState;
  passwordVisible: boolean;
  onTogglePassword: () => void;
  onChange: (form: RdpFormState) => void;
}) {
  return (
    <>
      <Field label="Host">
        <input
          name="rdpHost"
          placeholder="rdp.example.com"
          required
          value={form.host}
          onChange={(event) => onChange({ ...form, host: event.currentTarget.value })}
        />
      </Field>
      <div className="grid2">
        <Field label="Port" unit="TCP">
          <input
            name="rdpPort"
            type="number"
            required
            value={form.port}
            onChange={(event) => onChange({ ...form, port: event.currentTarget.value })}
          />
        </Field>
        <Field label="Domain">
          <input
            name="rdpDomain"
            placeholder="optional"
            value={form.domain}
            onChange={(event) => onChange({ ...form, domain: event.currentTarget.value })}
          />
        </Field>
      </div>
      <Field label="Username">
        <input
          name="rdpUsername"
          required
          value={form.username}
          onChange={(event) => onChange({ ...form, username: event.currentTarget.value })}
        />
      </Field>
      <Field label="Password">
        <SecretInput
          name="rdpPassword"
          value={form.password}
          visible={passwordVisible}
          onToggle={onTogglePassword}
          onChange={(password) => onChange({ ...form, password })}
        />
      </Field>
      <DisplaySizeFields
        prefix="rdp"
        width={form.width}
        height={form.height}
        onChange={(next) => onChange({ ...form, ...next })}
      />
    </>
  );
}

function VncSourceFields({
  form,
  passwordVisible,
  onTogglePassword,
  onChange,
}: {
  form: VncFormState;
  passwordVisible: boolean;
  onTogglePassword: () => void;
  onChange: (form: VncFormState) => void;
}) {
  return (
    <>
      <Field label="Host">
        <input
          name="vncHost"
          placeholder="vnc.example.com"
          required
          value={form.host}
          onChange={(event) => onChange({ ...form, host: event.currentTarget.value })}
        />
      </Field>
      <div className="grid2">
        <Field label="Port" unit="TCP">
          <input
            name="vncPort"
            type="number"
            required
            value={form.port}
            onChange={(event) => onChange({ ...form, port: event.currentTarget.value })}
          />
        </Field>
        <Field label="Password">
          <SecretInput
            name="vncPassword"
            value={form.password}
            visible={passwordVisible}
            required={false}
            onToggle={onTogglePassword}
            onChange={(password) => onChange({ ...form, password })}
          />
        </Field>
      </div>
      <DisplaySizeFields
        prefix="vnc"
        width={form.width}
        height={form.height}
        onChange={(next) => onChange({ ...form, ...next })}
      />
      <div className="toggleRow">
        <label>
          <input
            type="checkbox"
            checked={form.shared}
            onChange={(event) => onChange({ ...form, shared: event.currentTarget.checked })}
          />
          Shared
        </label>
        <label>
          <input
            type="checkbox"
            checked={form.viewOnly}
            onChange={(event) => onChange({ ...form, viewOnly: event.currentTarget.checked })}
          />
          View only
        </label>
      </div>
    </>
  );
}

function X11SourceFields({
  mode,
  enabled,
  onChange,
}: {
  mode: X11Mode;
  enabled: boolean;
  onChange: (mode: X11Mode) => void;
}) {
  return (
    <>
      <Field label="Capture">
        <select
          name="x11Mode"
          value={mode}
          onChange={(event) => onChange(event.currentTarget.value as X11Mode)}
        >
          <option value="window">MT5 window only</option>
          <option value="desktop">Entire desktop</option>
        </select>
      </Field>
      <p className="hint warning">
        {mode === "desktop"
          ? "Everything on the desktop is captured, including other windows, notifications and MT5 account details."
          : "The MT5 window may show account number, balance and open positions. Hide them before you go live."}
      </p>
      <p className="hint">
        The preview is a view-only mirror, letterboxed to fit. Use the Selkies desktop to
        control MT5. Pick 720p30 or 1080p30 when you start the stream.
      </p>
      {enabled ? null : (
        <p className="hint warning" role="status">
          Local X11 capture is not configured. Set X11_SOURCE_DISPLAY and
          X11_SOURCE_AUTHORITY on the studio container, restart it, then reload this page.
        </p>
      )}
    </>
  );
}

function DisplaySizeFields({
  prefix,
  width,
  height,
  onChange,
}: {
  prefix: string;
  width: string;
  height: string;
  onChange: (size: { width: string; height: string }) => void;
}) {
  return (
    <div className="grid2">
      <Field label="Width">
        <input
          name={`${prefix}Width`}
          type="number"
          min="640"
          max="3840"
          required
          value={width}
          onChange={(event) => onChange({ width: event.currentTarget.value, height })}
        />
      </Field>
      <Field label="Height">
        <input
          name={`${prefix}Height`}
          type="number"
          min="360"
          max="2160"
          required
          value={height}
          onChange={(event) => onChange({ width, height: event.currentTarget.value })}
        />
      </Field>
    </div>
  );
}

function Field({
  label,
  unit,
  children,
}: {
  label: string;
  unit?: string;
  children: ReactNode;
}) {
  return (
    <label className={`field ${unit ? "hasUnit" : ""}`}>
      <span>{label}</span>
      <div className="inputShell">
        {children}
        {unit ? <em>{unit}</em> : null}
      </div>
    </label>
  );
}

function SecretInput({
  name,
  value,
  visible,
  required = true,
  onToggle,
  onChange,
}: {
  name: string;
  value: string;
  visible: boolean;
  required?: boolean;
  onToggle: () => void;
  onChange: (value: string) => void;
}) {
  return (
    <div className="secretInput">
      <input
        name={name}
        type={visible ? "text" : "password"}
        required={required}
        value={value}
        onChange={(event: ChangeEvent<HTMLInputElement>) =>
          onChange(event.currentTarget.value)
        }
      />
      <button type="button" onClick={onToggle} aria-label={visible ? "Hide secret" : "Show secret"}>
        {visible ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
