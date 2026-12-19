import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { checkAppUpdate, type AppRelease } from "./appUpdates";
import { APP_VERSION } from "./environment";

/** 启动后检查更新，有新版本就弹窗提示 */
export default function UpdatePopup() {
  const [release, setRelease] = useState<AppRelease | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 12000);
    void (async () => {
      try {
        const r = await checkAppUpdate(APP_VERSION, controller.signal);
        if (r && r.available) setRelease(r);
      } catch {
        /* 检查失败不打扰用户 */
      } finally {
        window.clearTimeout(timer);
      }
    })();
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, []);

  if (!release || dismissed) return null;

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center" style={{ background: "rgba(0,0,0,.6)" }}
      role="dialog" aria-modal="true" aria-label="发现新版本">
      <div className="w-[86%] max-w-[340px] rounded-2xl p-5 shadow-2xl" style={{ background: "#1c1c1e", color: "#fff" }}>
        <div className="text-[17px] font-semibold">发现新版本 {release.tag}</div>
        {release.notes ? (
          <div className="mt-3 whitespace-pre-wrap text-[13px] leading-relaxed" style={{ color: "rgba(255,255,255,.7)" }}>
            {release.notes}
          </div>
        ) : null}
        <div className="mt-5 flex gap-3">
          <button className="flex-1 rounded-xl py-2.5 text-[14px]" style={{ background: "rgba(255,255,255,.12)", color: "#fff" }}
            onClick={() => setDismissed(true)}>稍后再说</button>
          <button className="flex-1 rounded-xl py-2.5 text-[14px] font-semibold" style={{ background: "#3b82f6", color: "#fff" }}
            onClick={() => { void invoke("open_url", { url: release.url }); }}>立即更新</button>
        </div>
      </div>
    </div>
  );
}
