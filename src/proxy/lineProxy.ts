import { invoke } from "@tauri-apps/api/core";
import { pluginCommand } from "../plugins/client";
import { buildMihomoConfig, mihomoNames, PROXY_PORT, PROXY_URL, type AirportNode } from "./airport";

export const LINE_STORE = "hghub.lineProxy.v1";
/** 测试用 mihomo 外部控制端口（与主线路的 9090 区分） */
export const TEST_CONTROLLER_PORT = 19091;
/** 主线路 mihomo 外部控制端口（延迟测试走它的 /proxies/{name}/delay） */
export const CONTROLLER_PORT = 19090;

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

/** 生成 mihomo 主线路配置：全部节点 + PROXY 选择组，选中节点排在第一位 */
export function lineProxyConfig(nodes: AirportNode[], selected: number): string {
  const names = mihomoNames(nodes);
  const name = names[Math.min(Math.max(selected, 0), names.length - 1)] || "";
  return buildMihomoConfig(nodes, name, PROXY_PORT, CONTROLLER_PORT);
}

export async function startLineProxy(nodes: AirportNode[], selected: number): Promise<void> {
  if (!nodes.length) throw new Error("没有可用的节点");
  const config = lineProxyConfig(nodes, selected);
  await invoke("proxy_core_start", { config });
  await pluginCommand("proxy.set", { mode: "custom", url: PROXY_URL });
}

type DelayItem = { name: string; ok: boolean; ms?: number | null; error?: string };

/**
 * 用 mihomo 延迟接口测试指定节点（与 Clash / Clash Meta 的 URLTest 同一口径）：
 * mihomo 临时起一个只有外部控制端口的内核（不占用 7890），逐节点请求
 * /proxies/{name}/delay?url=http://www.gstatic.com/generate_204，测完自动关闭。
 */
export async function testLineProxyNodes(
  nodes: AirportNode[],
  indices: number[],
  controllerPort: number = TEST_CONTROLLER_PORT,
): Promise<Record<number, LineTest>> {
  const names = mihomoNames(nodes);
  const wanted = indices.filter((i) => i >= 0 && i < nodes.length);
  const out: Record<number, LineTest> = {};
  if (!wanted.length) return out;

  const config = buildMihomoConfig(nodes, undefined, 0, controllerPort);
  const query = wanted.map((i) => names[i]);
  let rows: DelayItem[] = [];
  try {
    rows = await invoke<DelayItem[]>("proxy_core_test", { config, port: controllerPort, names: query });
  } catch (e) {
    const msg = (e as { message?: string })?.message ? String((e as { message?: string }).message) : String(e);
    for (const i of wanted) out[i] = { ok: false, ms: null, error: msg };
    return out;
  }
  const byName = new Map((Array.isArray(rows) ? rows : []).map((r) => [String(r.name), r]));
  for (const i of wanted) {
    const r = byName.get(names[i]);
    out[i] = r ? { ok: !!r.ok, ms: r.ms ?? null, error: r.error } : { ok: false, ms: null, error: "测试无结果" };
  }
  return out;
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
  const index = Math.min(Math.max(saved.selected, 0), saved.nodes.length - 1);
  try {
    await startLineProxy(saved.nodes, index);
  } catch (e) {
    console.warn("[lineProxy] 自动连接失败:", e);
    try {
      await pluginCommand("proxy.set", { mode: "off" });
    } catch {
      /* ignore */
    }
  }
}
