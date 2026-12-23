import { invoke } from "@tauri-apps/api/core";
import { pluginCommand } from "../plugins/client";
import { buildSingBoxConfig, PROXY_URL, type AirportNode } from "./airport";

export const LINE_STORE = "hghub.lineProxy.v1";

export type LineTest = { ok: boolean; ms?: number | null; error?: string };

export type LineSaved = {
  url: string;
  nodes: AirportNode[];
  selected: number;
  enabled: boolean;
  results?: Record<string, LineTest>;
};

export function loadLineSaved(): LineSaved | null {
  try {
    const raw = localStorage.getItem(LINE_STORE);
    if (!raw) return null;
    const v = JSON.parse(raw) as LineSaved;
    if (!v || !Array.isArray(v.nodes)) return null;
    return {
      url: String(v.url || ""),
      nodes: v.nodes as AirportNode[],
      selected: Number(v.selected) || 0,
      enabled: !!v.enabled,
      results: v.results && typeof v.results === "object" ? (v.results as Record<string, LineTest>) : undefined,
    };
  } catch {
    return null;
  }
}

export function saveLineSaved(v: LineSaved): void {
  try {
    localStorage.setItem(LINE_STORE, JSON.stringify(v));
  } catch {
    /* ignore */
  }
}

export async function startLineProxy(node: AirportNode): Promise<void> {
  const config = JSON.stringify(buildSingBoxConfig(node));
  await invoke("proxy_core_start", { config });
  await pluginCommand("proxy.set", { mode: "custom", url: PROXY_URL });
}

/** 用临时内核（独立端口）测试一个节点是否可用，不影响当前已连接的线路 */
export async function testLineProxy(node: AirportNode, port: number): Promise<LineTest> {
  const config = JSON.stringify(buildSingBoxConfig(node, port));
  return await invoke<LineTest>("proxy_core_test", { config, port });
}

export async function stopLineProxy(): Promise<void> {
  try {
    await pluginCommand("proxy.set", { mode: "off" });
  } catch {
    /* ignore */
  }
  try {
    await invoke("proxy_core_stop");
  } catch {
    /* ignore */
  }
}

/** App 启动时自动恢复线路（仅上次处于“已启用”状态才自动连接） */
export async function autoStartLineProxy(): Promise<void> {
  const saved = loadLineSaved();
  if (!saved || !saved.enabled || !saved.nodes.length) return;
  const node = saved.nodes[Math.min(Math.max(saved.selected, 0), saved.nodes.length - 1)];
  if (!node) return;
  try {
    await startLineProxy(node);
  } catch (e) {
    console.warn("[lineProxy] 自动连接失败:", e);
    try {
      await pluginCommand("proxy.set", { mode: "off" });
    } catch {
      /* ignore */
    }
  }
}
