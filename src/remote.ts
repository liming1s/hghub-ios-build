import { invoke } from "@tauri-apps/api/core";

/** 远程服务地址：优先 IP 直连（不依赖域名），失败再回退到原域名 */
export const REMOTE_BASES = [
  "http://103.236.97.121:8088/hg-relay",
  "https://658666.xyz",
];

/** 走 Rust 原生网络请求文本（不经过 WebView），多地址自动回退 */
export async function remoteGet(pathWithQuery: string, headers?: Record<string, string>): Promise<string> {
  let lastErr = "";
  for (const base of REMOTE_BASES) {
    try {
      return await invoke<string>("proxy_core_fetch_subscription", { url: base + pathWithQuery, headers: headers ?? null });
    } catch (e) {
      lastErr = typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error("网络连接失败，请检查网络后重试" + (lastErr ? "（" + lastErr + "）" : ""));
}
