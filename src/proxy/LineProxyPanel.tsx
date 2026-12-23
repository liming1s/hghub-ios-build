import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { pluginError } from "../plugins/client";
import { parseSubscription, type AirportNode } from "./airport";
import { loadLineSaved, saveLineSaved, startLineProxy, stopLineProxy, testLineProxy, type LineTest } from "./lineProxy";

const SUB_PRESETS = [
  { name: "机场①", url: "https://7777699.xyz/api/v1/owo?OwO=19f5ea820dafa3a94cf7b77d34892dd4" },
  { name: "机场②", url: "https://dasho.xn--cp3a08l.com/api/v1/pq/15c2f03ede1303e0821b0afd62abc8ba" },
];
const DEFAULT_SUB = SUB_PRESETS[0].url;
const TEST_PORTS = [7891, 7892];

const btn = {
  padding: "7px 12px",
  borderRadius: "10px",
  fontSize: "12px",
  background: "rgba(127,127,127,.22)",
  color: "inherit",
  border: "1px solid rgba(127,127,127,.25)",
  whiteSpace: "nowrap" as const,
};
const btnPrimary = { ...btn, background: "#3b82f6", borderColor: "#3b82f6", color: "#fff", fontWeight: 600 };

type CoreStatus = { alive: boolean; portOpen: boolean; log: string };

export default function LineProxyPanel() {
  const initial = loadLineSaved();
  const [presets, setPresets] = useState(SUB_PRESETS);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const text = await invoke<string>("proxy_core_fetch_subscription", { url: "https://658666.xyz/pub/subs.json" });
        const arr = JSON.parse(text);
        if (Array.isArray(arr)) {
          const list = arr
            .filter((x: any) => x && typeof x.url === "string" && /^https?:\/\//i.test(x.url))
            .map((x: any) => ({ name: String(x.name || "订阅"), url: String(x.url) }));
          if (live && list.length) setPresets(list);
        }
      } catch { /* 拉取失败用内置预设 */ }
    })();
    return () => { live = false; };
  }, []);
  const [url, setUrl] = useState(initial?.url || DEFAULT_SUB);
  const [nodes, setNodes] = useState<AirportNode[]>(initial?.nodes || []);
  const [selected, setSelected] = useState<number>(initial?.selected || 0);
  const [enabled, setEnabled] = useState<boolean>(!!initial?.enabled);
  const [results, setResults] = useState<Record<string, LineTest>>(initial?.results || {});
  const resultsRef = useRef<Record<string, LineTest>>({ ...(initial?.results || {}) });
  const cancelRef = useRef(false);
  const [busy, setBusy] = useState("");
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [status, setStatus] = useState<CoreStatus | null>(null);

  const refresh = async () => {
    try {
      const s = await invoke<CoreStatus>("proxy_core_status");
      setStatus(s);
      if (!s.alive && !s.portOpen) {
        setEnabled((cur) => {
          if (!cur) return cur;
          const saved = loadLineSaved();
          if (saved) saveLineSaved({ ...saved, enabled: false });
          return false;
        });
      }
    } catch {
      /* 非安卓平台没有线路内核 */
    }
  };

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (presets.length && !presets.some((p) => p.url === url)) {
      setUrl(presets[0].url);
    }
  }, [presets, url]);

  const persist = (next: Partial<{ url: string; nodes: AirportNode[]; selected: number; enabled: boolean; results: Record<string, LineTest> }>) => {
    saveLineSaved({
      url: next.url ?? url,
      nodes: next.nodes ?? nodes,
      selected: next.selected ?? selected,
      enabled: next.enabled ?? enabled,
      results: next.results ?? resultsRef.current,
    });
  };

  const applyResults = (next: Record<string, LineTest>) => {
    resultsRef.current = next;
    setResults(next);
    persist({ results: next });
  };

  const runOne = async (index: number, port: number): Promise<LineTest> => {
    try {
      return await testLineProxy(nodes[index], port);
    } catch (e) {
      return { ok: false, error: (e as any)?.message ? pluginError(e) : String(e) };
    }
  };

  const fetchNodes = async () => {
    setBusy("fetch");
    setError("");
    setNotice("");
    try {
      const text = await invoke<string>("proxy_core_fetch_subscription", { url });
      const list = parseSubscription(text);
      setNodes(list);
      setSelected(0);
      applyResults({});
      persist({ url, nodes: list, selected: 0 });
      setNotice(`已拉取 ${list.length} 个节点，可先「测试当前节点」或「测试全部线路」`);
    } catch (e) {
      setError((e as any)?.message ? pluginError(e) : String(e));
    } finally {
      setBusy("");
    }
  };

  const start = async (index = selected) => {
    const node = nodes[index];
    if (!node) return;
    setBusy("start");
    setError("");
    setNotice("");
    try {
      await startLineProxy(node);
      setEnabled(true);
      persist({ url, nodes, selected: index, enabled: true });
      setNotice(`已通过「${node.name}」启动`);
      await refresh();
    } catch (e) {
      setEnabled(false);
      persist({ enabled: false });
      setError((e as any)?.message ? pluginError(e) : String(e));
    } finally {
      setBusy("");
    }
  };

  const stop = async () => {
    setBusy("stop");
    setError("");
    try {
      await stopLineProxy();
      setEnabled(false);
      persist({ enabled: false });
      setNotice("线路已停止，插件改为直连");
      await refresh();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  const onSelect = (index: number) => {
    setSelected(index);
    persist({ selected: index });
    if (enabled) void start(index);
  };

  const testSelected = async () => {
    if (!nodes[selected]) return;
    setBusy("test");
    setError("");
    setNotice("正在测试当前节点…");
    const r = await runOne(selected, TEST_PORTS[0]);
    applyResults({ ...resultsRef.current, [selected]: r });
    setNotice(r.ok ? `当前节点可用 · ${r.ms ?? 0} ms` : `当前节点不可用：${r.error || "连接失败"}`);
    setBusy("");
  };

  const testAll = async () => {
    if (!nodes.length) return;
    cancelRef.current = false;
    setBusy("testall");
    setError("");
    setNotice("");
    const total = nodes.length;
    let done = 0;
    setProgress({ done, total });
    setNotice("正在测试全部节点…");
    for (let i = 0; i < total; i += TEST_PORTS.length) {
      if (cancelRef.current) break;
      const batch: number[] = [];
      for (let k = 0; k < TEST_PORTS.length && i + k < total; k++) batch.push(i + k);
      const rs = await Promise.all(batch.map((idx, k) => runOne(idx, TEST_PORTS[k])));
      const merged: Record<string, LineTest> = { ...resultsRef.current };
      for (let k = 0; k < batch.length; k++) merged[batch[k]] = rs[k];
      applyResults(merged);
      done += batch.length;
      setProgress({ done, total });
      setNotice(`正在测试 ${Math.min(done, total)}/${total}…`);
    }
    setBusy("");
    if (cancelRef.current) {
      setNotice("已停止测试，已测结果保留");
    } else {
      const good = Object.entries(resultsRef.current).filter(([k, v]) => v.ok && Number(k) < total).length;
      setNotice(`测试完成：${good}/${total} 个节点可用`);
    }
  };

  const cancelTest = () => {
    cancelRef.current = true;
  };

  const running = !!status && status.alive && status.portOpen;
  const selectedResult = results[selected];

  return (
    <section
      className="hpp-line-proxy"
      style={{ margin: "14px 16px 0", padding: "12px 16px", borderRadius: "14px", background: "rgba(127,127,127,.12)" }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
        <div style={{ fontSize: "13px", fontWeight: 600 }}>
          线路加速 · 测试版{running ? " · 已连接" : enabled ? " · 启动中" : ""}
        </div>
        <span style={{ fontSize: "11px", opacity: 0.6 }}>{nodes.length ? nodes.length + " 个节点" : ""}</span>
      </div>

      <div style={{ display: "flex", gap: "6px", marginTop: "8px", flexWrap: "wrap", alignItems: "center" }}>
        {presets.map(p => (
          <button key={p.url} type="button" disabled={busy !== ""} onClick={() => setUrl(p.url)}
            style={{ ...btn, padding: "4px 10px", fontSize: "11px", ...(url === p.url ? { color: "#3b82f6", borderColor: "#3b82f6" } : {}) }}>
            {p.name}
          </button>
        ))}
        <span style={{ fontSize: "11px", opacity: 0.55 }}>选一个订阅，再点「拉取节点」</span>
      </div>
      <div style={{ display: "flex", gap: "6px", marginTop: "8px" }}>
        <div
          aria-label="当前订阅"
          style={{
            flex: 1, minWidth: 0, fontSize: "12px", padding: "7px 9px", borderRadius: "10px",
            border: "1px solid rgba(127,127,127,.3)", opacity: 0.75,
            userSelect: "none", WebkitUserSelect: "none", pointerEvents: "none",
            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
          } as React.CSSProperties}
        >
          已选订阅：{presets.find((p) => p.url === url)?.name || "未选择"}
        </div>
        <button type="button" style={btn} disabled={busy !== ""} onClick={() => void fetchNodes()}>
          {busy === "fetch" ? "拉取中…" : "拉取节点"}
        </button>
      </div>

      {nodes.length > 0 && (
        <select
          aria-label="选择节点"
          value={selected}
          onChange={(e) => onSelect(Number(e.target.value))}
          style={{
            marginTop: "8px", width: "100%", fontSize: "12px", padding: "7px 8px", borderRadius: "10px",
            border: "1px solid rgba(127,127,127,.3)", background: "transparent", color: "inherit",
          }}
        >
          {nodes.map((n, i) => {
            const r = results[i];
            return (
              <option key={i} value={i} style={{ color: "#000" }}>
                {n.name}（{n.type}）{r ? (r.ok ? ` ✓ ${r.ms ?? 0}ms` : " ✗") : ""}
              </option>
            );
          })}
        </select>
      )}

      {selectedResult ? (
        <div style={{ marginTop: "6px", fontSize: "12px", color: selectedResult.ok ? "#22c55e" : "#ef4444", wordBreak: "break-all" }}>
          {selectedResult.ok ? `✓ 当前节点可用 · ${selectedResult.ms ?? 0} ms` : `✗ 当前节点不可用：${selectedResult.error || "连接失败"}`}
        </div>
      ) : null}

      <div style={{ display: "flex", gap: "8px", marginTop: "8px", flexWrap: "wrap" }}>
        <button type="button" style={btnPrimary} disabled={!nodes.length || busy !== ""} onClick={() => void start()}>
          {busy === "start" ? "启动中…" : "启动线路"}
        </button>
        <button type="button" style={btn} disabled={busy !== ""} onClick={() => void stop()}>
          {busy === "stop" ? "停止中…" : "停止线路"}
        </button>
      </div>
      <div style={{ display: "flex", gap: "8px", marginTop: "8px", flexWrap: "wrap" }}>
        <button type="button" style={btn} disabled={!nodes.length || busy !== ""} onClick={() => void testSelected()}>
          {busy === "test" ? "测试中…" : "测试当前节点"}
        </button>
        <button type="button" style={btn} disabled={!nodes.length || busy !== ""} onClick={() => void testAll()}>
          {busy === "testall" ? `测试中 ${progress.done}/${progress.total}…` : "测试全部线路"}
        </button>
        {busy === "testall" ? (
          <button type="button" style={btn} onClick={cancelTest}>
            停止测试
          </button>
        ) : null}
      </div>

      {notice ? <div style={{ marginTop: "6px", fontSize: "12px", opacity: 0.75 }}>{notice}</div> : null}
      {error ? (
        <div style={{ marginTop: "6px", fontSize: "12px", color: "#ef4444", wordBreak: "break-all" }}>{error}</div>
      ) : null}
      {!running && status?.log ? (
        <div style={{ marginTop: "4px", fontSize: "11px", opacity: 0.55, maxHeight: "84px", overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
          {status.log.slice(-500)}
        </div>
      ) : null}

      <div style={{ marginTop: "8px", fontSize: "11px", opacity: 0.55, lineHeight: 1.5 }}>
        测试会为每个节点临时起一个内核（不影响当前已连接的线路），完成后自动关闭。测试结果为该节点能否通过代理访问海外测试地址；✓ 后面是延迟，✗ 表示不可用。
      </div>
    </section>
  );
}
