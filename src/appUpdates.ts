// 应用更新检查：读取服务器上的 version.json
const UPDATE_URL = "https://658666.xyz/pub/version.json";
import { platform } from "./environment";
import { remoteGet } from "./remote";

export type AppRelease = { tag: string; url: string; available: boolean; notes?: string };

function compareNumeric(left: string, right: string): number {
  if (left.length !== right.length) return left.length > right.length ? 1 : -1;
  return left === right ? 0 : left > right ? 1 : -1;
}

function versionParts(value: string) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/.exec(value);
  const prerelease = match?.[4]?.split(".") ?? [];
  if (!match || prerelease.some(part => /^0\d+$/.test(part))) throw new Error("无法识别版本号，请稍后重试");
  return { core: match.slice(1, 4), prerelease };
}

// SemVer precedence: numeric components, then prerelease identifiers; ignore build metadata.
export function compareVersions(left: string, right: string): number {
  const a = versionParts(left), b = versionParts(right);
  for (let i = 0; i < 3; i++) {
    const diff = compareNumeric(a.core[i], b.core[i]);
    if (diff !== 0) return diff;
  }
  if (!a.prerelease.length || !b.prerelease.length) return Number(!a.prerelease.length) - Number(!b.prerelease.length);
  for (let i = 0; i < Math.max(a.prerelease.length, b.prerelease.length); i++) {
    const x = a.prerelease[i], y = b.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return compareNumeric(x, y);
    if (nx !== ny) return nx ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export async function checkAppUpdate(currentVersion: string, signal: AbortSignal): Promise<AppRelease | null> {
  if (signal.aborted) throw new DOMException("aborted", "AbortError");
  let text: string;
  try {
    text = await Promise.race([
      remoteGet("/pub/version.json"),
      new Promise<never>((_, reject) => {
        const onAbort = () => reject(new DOMException("aborted", "AbortError"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error("无法连接更新服务器，请检查网络后重试");
  }
  let data: any;
  try { data = JSON.parse(text); }
  catch { throw new Error("更新服务器返回的信息无效，请稍后重试"); }
  if (data && data.ok === false && !data.version) return null;
  if (!data || typeof data.version !== "string" || typeof data.url !== "string") {
    throw new Error("更新服务器返回的信息无效，请稍后重试");
  }
  const tag = "v" + String(data.version).replace(/^v/, "");
  const available = compareVersions(tag, currentVersion) > 0;
  return {
    tag,
    url: platform === "ios" && typeof data.iosUrl === "string" && data.iosUrl ? data.iosUrl : data.url,
    available,
    notes: typeof data.notes === "string" ? data.notes : undefined,
  };
}
