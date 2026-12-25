import {
  buildStreamDestination,
  type RdpConfig,
  type StreamConfig,
  type VncConfig,
} from "@rdp-stream-studio/shared";

export type FfmpegAudioMode = "pulse" | "music-or-silence";

export type FfmpegCommandInput = {
  display: string;
  pulseSource: string;
  audioMode?: FfmpegAudioMode;
  musicInput?: FfmpegMusicInput;
  mirror?: boolean;
  captureResolution?: StreamConfig["resolution"];
  stream: StreamConfig;
};

export type FfmpegMusicInput = {
  input: string;
  loop: boolean;
  remote?: boolean;
  volume: number;
};

export type TigerVncCommandOptions = {
  display: string;
  passwordFile?: string;
};

export function buildFreeRdpArgs(config: RdpConfig): string[] {
  const args = [
    `/v:${config.host}:${config.port}`,
    `/u:${config.username}`,
    `/p:${config.password}`,
    `/size:${config.width}x${config.height}`,
    "/gfx:AVC444:on,progressive:on",
    "/network:lan",
    "/sound:sys:pulse",
    "/microphone:sys:pulse",
  ];

  if (config.domain) {
    args.push(`/d:${config.domain}`);
  }

  if (config.ignoreCertificate) {
    args.push("/cert:ignore");
  }

  return args;
}

export function buildTigerVncArgs(
  config: VncConfig,
  options: TigerVncCommandOptions,
): string[] {
  return [
    "-display",
    options.display,
    "-FullScreen=1",
    `-Shared=${config.shared ? 1 : 0}`,
    `-ViewOnly=${config.viewOnly ? 1 : 0}`,
    "-DesktopSize",
    `${config.width}x${config.height}`,
    ...(options.passwordFile ? ["-PasswordFile", options.passwordFile] : []),
    `${config.host}::${config.port}`,
  ];
}

export function buildMusicInputArgs(musicInput?: FfmpegMusicInput): string[] {
  if (!musicInput) {
    return [];
  }

  return [
    ...(musicInput.remote
      ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"]
      : []),
    ...(musicInput.loop ? ["-stream_loop", "-1"] : []),
    "-i",
    musicInput.input,
  ];
}

export function buildFfmpegArgs(input: FfmpegCommandInput): string[] {
  const { stream } = input;
  const audioMode = input.audioMode ?? "pulse";
  const gopFrames = stream.fps * stream.keyframeSeconds;
  const captureResolution = input.captureResolution ?? stream.resolution;
  const shouldScale =
    captureResolution.width !== stream.resolution.width ||
    captureResolution.height !== stream.resolution.height;
  const baseArgs = [
    "-hide_banner",
    "-loglevel",
    "info",
    "-f",
    "x11grab",
    "-draw_mouse",
    input.mirror ? "0" : "1",
    "-framerate",
    String(stream.fps),
    "-video_size",
    `${captureResolution.width}x${captureResolution.height}`,
    "-i",
    input.display,
    ...buildAudioInputArgs(input, audioMode),
  ];

  const audioArgs = buildAudioMapArgs(input.musicInput, audioMode);

  return [
    ...baseArgs,
    ...audioArgs,
    "-r",
    String(stream.fps),
    ...(input.mirror ? ["-filter_threads", "2", "-threads:v", "3"] : []),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-tune",
    "zerolatency",
    "-b:v",
    `${stream.videoBitrateKbps}k`,
    "-maxrate",
    `${stream.videoBitrateKbps}k`,
    "-bufsize",
    `${stream.videoBitrateKbps * 2}k`,
    ...(shouldScale
      ? [
          "-vf",
          `scale=${stream.resolution.width}:${stream.resolution.height}:flags=fast_bilinear`,
        ]
      : []),
    "-pix_fmt",
    "yuv420p",
    "-g",
    String(gopFrames),
    "-keyint_min",
    String(gopFrames),
    "-sc_threshold",
    "0",
    "-c:a",
    "aac",
    "-b:a",
    `${stream.audioBitrateKbps}k`,
    "-ar",
    "44100",
    "-f",
    "flv",
    buildStreamDestination(stream),
  ];
}

function buildAudioInputArgs(
  input: FfmpegCommandInput,
  audioMode: FfmpegAudioMode,
): string[] {
  if (audioMode === "pulse") {
    return [
      "-f",
      "pulse",
      "-i",
      input.pulseSource,
      ...buildMusicInputArgs(input.musicInput),
    ];
  }

  if (input.musicInput) {
    return buildMusicInputArgs(input.musicInput);
  }

  return [
    "-f",
    "lavfi",
    "-i",
    "anullsrc=channel_layout=stereo:sample_rate=44100",
  ];
}

function buildAudioMapArgs(
  musicInput: FfmpegMusicInput | undefined,
  audioMode: FfmpegAudioMode,
): string[] {
  if (audioMode === "pulse") {
    return musicInput
      ? [
          "-filter_complex",
          `[2:a]volume=${musicInput.volume}[music];[1:a][music]amix=inputs=2:duration=first:dropout_transition=2[aout]`,
          "-map",
          "0:v",
          "-map",
          "[aout]",
        ]
      : ["-map", "0:v", "-map", "1:a"];
  }

  return musicInput
    ? [
        "-filter_complex",
        `[1:a]volume=${musicInput.volume}[aout]`,
        "-map",
        "0:v",
        "-map",
        "[aout]",
      ]
    : ["-map", "0:v", "-map", "1:a"];
}
