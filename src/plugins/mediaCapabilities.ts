import Hls from "hls.js";
import type { Codec } from "./protocol";

export interface MediaCapabilities {
  codecs: Codec[];
  formats: ("hls" | "progressive")[];
}

/** iPhone / iPad（含 iPadOS 桌面 UA、触摸屏 MacIntel） */
export function isIOSDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  return navigator.platform === "MacIntel" && (navigator as unknown as { maxTouchPoints?: number }).maxTouchPoints! > 1;
}

// Use exactly the path VideoSurface selects, including Hls.js's preference for
// ManagedMediaSource. OS decoder lists do not describe WebView playback.
export function hlsPlaybackPath(video: HTMLVideoElement): "mse" | "native" | "unsupported" {
  // iOS 的 WebKit 在本地加载的页面（tauri:// 自定义 scheme）里会拒绝 ManagedMediaSource，
  // hls.js 的 isSupported() 虽然为 true，但 attach 后会直接致命失败（安卓无此问题）。
  // 所以 iOS 一律走系统原生 HLS（AVPlayer）。
  if (!isIOSDevice() && Hls.isSupported()) return "mse";
  return video.canPlayType("application/vnd.apple.mpegurl") || video.canPlayType("application/x-mpegURL")
    ? "native" : "unsupported";
}

export function probeMediaCapabilities(): MediaCapabilities {
  const video = document.createElement("video");
  const mse = Hls.getMediaSource();
  const hlsPath = hlsPlaybackPath(video);
  const candidates: [Codec, string[]][] = [
    ["h264", ["avc1.42E01E"]],
    ["hevc", ["hvc1.1.6.L93.B0", "hev1.1.6.L93.B0"]],
    ["av1", ["av01.0.04M.08"]],
  ];
  const fileAudio = video.canPlayType('audio/mp4; codecs="mp4a.40.2"') === "probably";
  const mseAudio = hlsPath === "mse" && !!mse?.isTypeSupported('audio/mp4; codecs="mp4a.40.2"');
  const progressive = candidates.filter(([, profiles]) => fileAudio && profiles.some(
    profile => video.canPlayType(`video/mp4; codecs="${profile}"`) === "probably",
  )).map(([codec]) => codec);
  const hls = hlsPath === "mse" ? candidates.filter(([, profiles]) => mseAudio && profiles.some(
    profile => mse?.isTypeSupported(`video/mp4; codecs="${profile}"`),
  )).map(([codec]) => codec) : hlsPath === "native" ? progressive : [];
  // The protocol has no per-format codec matrix. Declare the conservative
  // intersection of enabled paths so a plugin can choose either advertised format.
  const paths = [progressive, hls].filter(codecs => codecs.length > 0);
  return {
    codecs: candidates.map(([codec]) => codec).filter(codec => paths.length > 0 && paths.every(path => path.includes(codec))),
    formats: [...(hls.length ? ["hls" as const] : []), ...(progressive.length ? ["progressive" as const] : [])],
  };
}
