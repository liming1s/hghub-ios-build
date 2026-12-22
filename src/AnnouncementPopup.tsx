import { useEffect, useState } from "react";

const ANNOUNCEMENT_URL = "https://658666.xyz/pub/announcement.json";
const SEEN_KEY = "hghub.announcement.seen";

type Announcement = { enabled?: boolean; title?: string; content?: string; updatedAt?: number };

/** 启动时拉取公告，有启用且未看过的新公告就弹窗 */
export default function AnnouncementPopup() {
  const [ann, setAnn] = useState<Announcement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 12000);
    void (async () => {
      try {
        const res = await fetch(ANNOUNCEMENT_URL, { cache: "no-store", signal: controller.signal });
        if (!res.ok) return;
        const data = (await res.json()) as Announcement;
        if (!data || !data.enabled || !data.content || !data.content.trim()) return;
        const stamp = String(data.updatedAt || data.content);
        let seen = "";
        try { seen = localStorage.getItem(SEEN_KEY) || ""; } catch { /* ignore */ }
        if (seen === stamp) return;
        setAnn(data);
      } catch {
        /* 公告拉取失败不打扰用户 */
      } finally {
        window.clearTimeout(timer);
      }
    })();
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, []);

  if (!ann) return null;

  const dismiss = () => {
    try { localStorage.setItem(SEEN_KEY, String(ann.updatedAt || ann.content || "")); } catch { /* ignore */ }
    setAnn(null);
  };

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center" style={{ background: "rgba(0,0,0,.6)" }}
      role="dialog" aria-modal="true" aria-label={ann.title || "公告"}>
      <div className="w-[86%] max-w-[360px] rounded-2xl p-5 shadow-2xl" style={{ background: "#1c1c1e", color: "#fff" }}>
        <div className="text-[17px] font-semibold">{ann.title || "公告"}</div>
        <div className="mt-3 whitespace-pre-wrap text-[13px] leading-relaxed max-h-[55vh] overflow-y-auto" style={{ color: "rgba(255,255,255,.78)" }}>
          {ann.content}
        </div>
        <button className="mt-5 w-full rounded-xl py-2.5 text-[14px] font-semibold" style={{ background: "#3b82f6", color: "#fff" }}
          onClick={dismiss}>我知道了</button>
      </div>
    </div>
  );
}
