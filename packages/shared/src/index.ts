import { z } from "zod";

export const ResolutionSchema = z.object({
  width: z.number().int().min(640).max(3840).default(1920),
  height: z.number().int().min(360).max(2160).default(1080),
});

// A remote source host must be a bare hostname or IP. People paste URLs (e.g.
// the noVNC preview URL) into the host field, which breaks the RDP/VNC clients,
// so strip any scheme, credentials, and path, and reject an embedded port.
export function normalizeHost(value: string): string {
  return value
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/^[^@/]*@/, "")
    .replace(/[/?#].*$/, "")
    .trim();
}

export const HostSchema = z
  .string()
  .trim()
  .min(1, "host is required")
  .transform(normalizeHost)
  .refine((host) => host.length > 0, "host is required")
  .refine(
    (host) => !/^[^:]+:\d+$/.test(host),
    "host must be a hostname or IP without a port; set the port field separately",
  );

export const RdpConfigSchema = z.object({
  type: z.literal("rdp").default("rdp"),
  host: HostSchema,
  port: z.number().int().min(1).max(65535).default(3389),
  username: z.string().trim().min(1, "username is required"),
  password: z.string().min(1, "password is required"),
  domain: z.string().trim().optional(),
  width: z.number().int().min(640, "width must be at least 640").default(1920),
  height: z.number().int().min(360, "height must be at least 360").default(1080),
  ignoreCertificate: z.boolean().default(true),
});

export const VncConfigSchema = z.object({
  type: z.literal("vnc"),
  host: HostSchema,
  port: z.number().int().min(1).max(65535).default(5900),
  password: z.string().optional(),
  width: z.number().int().min(640, "width must be at least 640").default(1920),
  height: z.number().int().min(360, "height must be at least 360").default(1080),
  shared: z.boolean().default(true),
  viewOnly: z.boolean().default(false),
});

export const X11ConfigSchema = z.strictObject({
  type: z.literal("x11"),
  mode: z.enum(["window", "desktop"]).default("window"),
});
export type X11Config = z.infer<typeof X11ConfigSchema>;

export const RemoteSourceConfigSchema = z.preprocess((input) => {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input;
  }

  return "type" in input ? input : { ...input, type: "rdp" };
}, z.discriminatedUnion("type", [RdpConfigSchema, VncConfigSchema, X11ConfigSchema]));

export const StreamConfigSchema = z.object({
  platform: z.enum(["youtube", "twitch", "generic"]).default("youtube"),
  ingestUrl: z.string().trim().url("ingestUrl must be a valid RTMP/RTMPS URL"),
  streamKey: z.string().trim().min(1, "streamKey is required"),
  resolution: ResolutionSchema.default({ width: 1920, height: 1080 }),
  fps: z.number().int().min(15).max(60).default(30),
  videoBitrateKbps: z.number().int().min(1000).max(51000).default(6000),
  audioBitrateKbps: z.number().int().min(64).max(384).default(128),
  keyframeSeconds: z.number().int().min(1).max(4).default(2),
});

export const LastStreamSummarySchema = z.object({
  status: z.enum(["active", "interrupted"]),
  safeDestination: z.string(),
  platform: z.enum(["youtube", "twitch", "generic"]),
  ingestUrl: z.string(),
  resolution: ResolutionSchema,
  fps: z.number().int(),
  videoBitrateKbps: z.number().int(),
  audioBitrateKbps: z.number().int(),
  keyframeSeconds: z.number().int(),
  musicSourceKind: z.enum(["none", "uploaded", "url"]),
  sourceType: z.enum(["rdp", "vnc", "x11"]).optional(),
  updatedAt: z.string(),
  reason: z.string().optional(),
  canRestart: z.boolean().default(true),
  canAutoRestart: z.boolean().default(false),
});

const MusicVolumeSchema = z.number().min(0).max(1).default(0.3);

export const MusicSourceSchema = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("none"),
      volume: MusicVolumeSchema,
    }),
    z.object({
      kind: z.literal("uploaded"),
      path: z.string().trim().min(1, "music path is required"),
      volume: MusicVolumeSchema,
    }),
    z.object({
      kind: z.literal("url"),
      url: z.string().trim().url("music URL must be a valid URL"),
      volume: MusicVolumeSchema,
    }),
  ])
  .default({ kind: "none", volume: 0.3 });

export const SessionStateSchema = z.object({
  rdp: z.enum(["idle", "connecting", "connected", "failed"]).default("idle"),
  source: z.enum(["idle", "connecting", "connected", "failed"]).default("idle"),
  sourceType: z.enum(["rdp", "vnc", "x11"]).optional(),
  stream: z.enum(["idle", "starting", "live", "failed"]).default("idle"),
  safeDestination: z.string().optional(),
  lastStream: LastStreamSummarySchema.optional(),
  logs: z.array(z.string()).default([]),
});

export type RdpConfig = z.infer<typeof RdpConfigSchema>;
export type VncConfig = z.infer<typeof VncConfigSchema>;
export type RemoteSourceConfig = z.infer<typeof RemoteSourceConfigSchema>;
export type StreamConfig = z.infer<typeof StreamConfigSchema>;
export type LastStreamSummary = z.infer<typeof LastStreamSummarySchema>;
export type MusicSource = z.infer<typeof MusicSourceSchema>;
export type SessionState = z.infer<typeof SessionStateSchema>;

export function parseRdpConfig(input: unknown): RdpConfig {
  return RdpConfigSchema.parse(input);
}

export function parseRemoteSourceConfig(input: unknown): RemoteSourceConfig {
  return RemoteSourceConfigSchema.parse(input);
}

export function parseStreamConfig(input: unknown): StreamConfig {
  return StreamConfigSchema.parse(input);
}

export function parseMusicSource(input: unknown): MusicSource {
  return MusicSourceSchema.parse(input);
}

export function buildStreamDestination(stream: StreamConfig): string {
  const base = stream.ingestUrl.replace(/\/+$/, "");
  return `${base}/${stream.streamKey}`;
}

export function buildSafeStreamDestination(stream: StreamConfig): string {
  const base = stream.ingestUrl.replace(/\/+$/, "");
  return `${base}/********`;
}

export function redactSecrets(message: string, secrets: string[]): string {
  return secrets
    .filter((secret) => secret.length > 0)
    .reduce(
      (safeMessage, secret) => safeMessage.split(secret).join("********"),
      message,
    );
}
