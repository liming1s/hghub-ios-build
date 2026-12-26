import React, { useEffect, useState } from "react";
import CryptoJS from "crypto-js";
import { invoke } from "@tauri-apps/api/core";
import { pluginCommand } from "./plugins/client";
import { BUILTIN_PLUGINS } from "./builtin";
import { autoStartLineProxy } from "./proxy/lineProxy";

/* 授权门禁 + 内置插件自动导入
 * 流程：输卡密 → 请求授权服务器 → 解密配置 → 写入本地 → 自动导入内置插件 → 进入主界面
 */

const AUTH_SERVER = "https://658666.xyz/v1";
const APP_SALT = "xl-2026-app-config-v1";
const LICENSE_STORE = "hghub.license.v1";
const DEVICE_STORE = "hghub.device.v1";

interface StoredLicense {
  key: string;
  product: string;
  productName: string;
  expiresAt: number;
  verifiedAt: number;
}

async function deviceId(): Promise<string> {
  // 安卓：用 ANDROID_ID 作为设备指纹（同一台手机重装应用后不变）→ 一机一码
  try {
    const androidId = await invoke<string>("device_id");
    if (androidId && androidId.trim()) {
      const d = "and-" + androidId.trim();
      localStorage.setItem(DEVICE_STORE, d);
      return d;
    }
  } catch {
    /* 非安卓平台或无插件时回退到本地 ID */
  }
  let d = localStorage.getItem(DEVICE_STORE);
  if (!d) {
    d = "dev-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(DEVICE_STORE, d);
  }
  return d;
}

function readLicense(): StoredLicense | null {
  try {
    const raw = localStorage.getItem(LICENSE_STORE);
    if (!raw) return null;
    const o = JSON.parse(raw) as StoredLicense;
    if (!o || !o.key) return null;
    if (o.expiresAt && Date.now() >= o.expiresAt) return null;
    return o;
  } catch {
    return null;
  }
}

function decryptConfig(box: { iv: string; data: string }, key: string, dev: string): any {
  const keyWA = CryptoJS.SHA256(key + "|" + dev + "|" + APP_SALT);
  const params = CryptoJS.lib.CipherParams.create({
    ciphertext: CryptoJS.enc.Base64.parse(box.data),
  });
  const dec = CryptoJS.AES.decrypt(params, keyWA, {
    iv: CryptoJS.enc.Base64.parse(box.iv),
    mode: CryptoJS.mode.CBC,
    padding: CryptoJS.pad.Pkcs7,
  });
  const text = dec.toString(CryptoJS.enc.Utf8);
  if (!text) throw new Error("授权配置解密失败");
  return JSON.parse(text);
}

async function verifyKey(key: string): Promise<StoredLicense> {
  const dev = await deviceId();
  const res = await fetch(AUTH_SERVER + "/app/config?device=" + encodeURIComponent(dev), {
    headers: { "X-License-Key": key },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error("授权服务器返回异常");
  }
  if (!res.ok || !body || body.ok === false) {
    throw new Error((body && body.message) || "授权失败（HTTP " + res.status + "）");
  }
  const cfg = decryptConfig(body.data, key, dev);
  return {
    key,
    product: cfg.product,
    productName: cfg.productName,
    expiresAt: cfg.expiresAt,
    verifiedAt: Date.now(),
  };
}

/* 把内置插件导入 HGhub（已存在就跳过） */
/** 已从内置清单删除的失效插件：升级后自动从已装列表移除 */
const REMOVED_BUILTIN_IDS: string[] = [];

async function ensureBuiltinPlugins(onProgress?: (s: string) => void): Promise<void> {
  let installed: any[] = [];
  try {
    const list = await pluginCommand<any[]>("list", {});
    installed = Array.isArray(list) ? list : [];
  } catch {
    installed = [];
  }
  const haveIds = new Set(installed.map((p) => p && p.meta && p.meta.id).filter(Boolean));
  const versions = new Map<string, string>();
  const names = new Map<string, string>();
  for (const p of installed) {
    const id = p && p.meta && p.meta.id;
    if (id) {
      versions.set(id, String((p.meta && p.meta.version) || ""));
      names.set(id, String((p.meta && p.meta.name) || ""));
    }
  }
  for (const id of REMOVED_BUILTIN_IDS) {
    if (haveIds.has(id)) {
      try { await pluginCommand("remove", { id }); installed = installed.filter((p) => p && p.meta && p.meta.id !== id); haveIds.delete(id); } catch (e) { console.warn("[builtin] 移除失效插件失败:", id, e); }
    }
  }

  const isNewer = (a: string, b: string) => {
    const x = a.split(".").map(Number), y = b.split(".").map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d !== 0) return d > 0;
    }
    return false;
  };

  for (const bp of BUILTIN_PLUGINS) {
    if (haveIds.has(bp.id + ".source")) continue;
    const cur = versions.get(bp.id);
    if (cur !== undefined) {
      const metaAt = bp.code.indexOf("export const meta");
      const metaHead = metaAt >= 0 ? bp.code.slice(metaAt, metaAt + 4000) : bp.code.slice(0, 4000);
      const mv = /version\s*:\s*['"]([^'"]+)['"]/.exec(metaHead);
      const ver = mv ? mv[1] : "";
      const sameName = names.get(bp.id) === bp.name;
      if (sameName && (!ver || !isNewer(ver, cur))) continue;
    }
    try {
      onProgress?.("正在安装 " + bp.name + "…");
      await pluginCommand("import", { code: bp.code, allowDowngrade: true, installOnly: false });
      await new Promise((r) => setTimeout(r, 200));
    } catch (e) {
      console.warn("[builtin] 导入失败:", bp.name, e);
    }
  }

  const builtinIds = new Set(BUILTIN_PLUGINS.map((p) => p.id));
  for (const p of installed) {
    const id = p && p.meta && p.meta.id;
    if (id && /\.bak\d+$/.test(id) && !builtinIds.has(id)) {
      try { await pluginCommand("remove", { id }); } catch (e) { console.warn("[builtin] 清理旧重复插件失败:", id, e); }
    }
  }
}

export default function LicenseGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<"checking" | "gate" | "ready">("checking");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [hint, setHint] = useState("");
  const [info, setInfo] = useState<StoredLicense | null>(null);

  useEffect(() => {
    void (async () => {
      const saved = readLicense();
      if (!saved) {
        setState("gate");
        return;
      }
      // 有本地授权：直接进，后台刷新校验
      setInfo(saved);
      setState("ready");
      void (async () => {
        try {
          const fresh = await verifyKey(saved.key);
          localStorage.setItem(LICENSE_STORE, JSON.stringify(fresh));
          setInfo(fresh);
        } catch (e: any) {
          const m = String(e?.message || "");
          if (/到期|停用|不存在|DEVICE|失效/.test(m)) {
            localStorage.removeItem(LICENSE_STORE);
            setMsg(m);
            setState("gate");
          }
        }
      })();
      void ensureBuiltinPlugins();
      void autoStartLineProxy();
    })();
  }, []);

  async function submit() {
    const k = key.trim().toUpperCase();
    if (!k) {
      setMsg("请输入授权码");
      return;
    }
    setBusy(true);
    setMsg("");
    setHint("正在验证…");
    try {
      const lic = await verifyKey(k);
      localStorage.setItem(LICENSE_STORE, JSON.stringify(lic));
      setInfo(lic);
      setHint("正在安装内置插件…");
      await ensureBuiltinPlugins(setHint);
      setHint("");
      setState("ready");
      void autoStartLineProxy();
      // 让主界面重新拉插件列表
      window.dispatchEvent(new Event("hpp.changed"));
    } catch (e: any) {
      setMsg(String(e?.message || "验证失败，请检查网络"));
      setHint("");
    } finally {
      setBusy(false);
    }
  }

  if (state === "checking") {
    return (
      <div className="fixed inset-0 bg-canvas flex items-center justify-center text-fg">
        <div className="text-center">
          <div className="mb-3 text-lg font-semibold">HGhub</div>
          <div className="text-sm opacity-60">检查授权…</div>
        </div>
      </div>
    );
  }

  if (state === "gate") {
    return (
      <div className="fixed inset-0 bg-canvas flex flex-col justify-center px-7 text-fg">
        <div className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-2xl bg-accent text-2xl font-bold text-white">
          HG
        </div>
        <div className="mb-2 text-center text-xl font-semibold">输入授权码 解锁精彩影视</div>
        <div className="mb-8 text-center text-sm opacity-50">首次使用会自动绑定本设备</div>

        <input
          value={key}
          onChange={(e) => setKey(e.target.value.toUpperCase())}
          onKeyDown={(e) => {
            if (e.key === "Enter") void submit();
          }}
          placeholder="LG-XXXX-XXXX"
          autoComplete="off"
          spellCheck={false}
          className="mb-3 w-full rounded-xl border border-white/10 bg-black/30 px-4 py-3 text-center text-base tracking-wider outline-none focus:border-accent"
        />
        <button
          onClick={() => void submit()}
          disabled={busy}
          className="w-full rounded-xl bg-accent py-3 text-base font-semibold text-white disabled:opacity-50"
        >
          {busy ? "验证中…" : "进入"}
        </button>

        {msg ? <div className="mt-4 text-center text-sm text-red-400">{msg}</div> : null}
        {hint ? <div className="mt-2 text-center text-xs opacity-50">{hint}</div> : null}
        <div className="mt-6 text-center text-sm font-semibold text-amber-400">
          购买授权联系QQ 2741625118
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
