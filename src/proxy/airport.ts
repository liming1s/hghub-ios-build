// 机场订阅解析（Clash YAML / 通用 base64 节点）与 sing-box 配置生成
export type AirportNode = {
  name: string;
  type: string;
  server: string;
  port: number;
  opts: Record<string, any>;
};

export const PROXY_PORT = 17890;
export const PROXY_URL = "socks5h://127.0.0.1:17890";

const INFO_NAME = /剩余流量|距离下次重置|套餐到期|到期时间|过期时间|官网|流量重置/;
const SUPPORTED = ["vless", "vmess", "trojan", "ss", "hysteria2"];

function cleanName(v: unknown): string {
  return String(v ?? "").trim();
}

/* ---------- Clash flow 风格 YAML 解析（- { name: ..., type: ... }） ---------- */
function parseFlowValue(src: string): Record<string, any> {
  let i = 0;
  const n = src.length;
  const skip = () => { while (i < n && /\s/.test(src[i])) i++; };
  function quoted(): string {
    const q = src[i];
    i++;
    let out = "";
    while (i < n && src[i] !== q) {
      if (src[i] === "\\" && i + 1 < n) { out += src[i + 1]; i += 2; } else { out += src[i]; i++; }
    }
    if (i < n) i++;
    return out;
  }
  function scalar(stop: string): any {
    const start = i;
    while (i < n && !stop.includes(src[i])) i++;
    const raw = src.slice(start, i).trim();
    if (raw === "true") return true;
    if (raw === "false") return false;
    return raw;
  }
  function value(): any {
    skip();
    const c = src[i];
    if (c === "{") return map();
    if (c === "[") return list();
    if (c === "'" || c === '"') return quoted();
    return scalar(",}]");
  }
  function key(): string {
    skip();
    if (src[i] === "'" || src[i] === '"') return quoted();
    const start = i;
    while (i < n && src[i] !== ":") i++;
    return src.slice(start, i).trim();
  }
  function map(): Record<string, any> {
    i++;
    const obj: Record<string, any> = {};
    while (i < n) {
      skip();
      if (src[i] === "}") { i++; break; }
      if (src[i] === ",") { i++; continue; }
      const k = key();
      skip();
      if (src[i] === ":") i++;
      obj[k] = value();
      skip();
      if (src[i] === ",") i++;
    }
    return obj;
  }
  function list(): any[] {
    i++;
    const arr: any[] = [];
    while (i < n) {
      skip();
      if (src[i] === "]") { i++; break; }
      if (src[i] === ",") { i++; continue; }
      arr.push(value());
      skip();
      if (src[i] === ",") i++;
    }
    return arr;
  }
  skip();
  const v = value();
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function toNode(o: any): AirportNode | null {
  const rawType = String(o.type || "").toLowerCase();
  const type = rawType === "shadowsocks" ? "ss" : rawType;
  if (!SUPPORTED.includes(type)) return null;
  const name = cleanName(o.name);
  if (!name || INFO_NAME.test(name)) return null;
  const server = String(o.server || "").trim();
  const port = Number(o.port);
  if (!server || !port) return null;
  const opts = { ...o, type };
  return { name, type, server, port, opts };
}

function parseClash(text: string): AirportNode[] {
  const lines = text.replace(/\r/g, "").split("\n");
  const start = lines.findIndex((l) => /^\s*proxies\s*:/.test(l));
  const nodes: AirportNode[] = [];
  if (start < 0) return nodes;
  for (let idx = start + 1; idx < lines.length; idx++) {
    const line = lines[idx];
    // 下一个顶层 key
    if (/^[^\s#]/.test(line) && line.trim() !== "") break;
    const m = /^\s*-\s*(\{.*\})\s*$/.exec(line);
    if (!m) continue;
    try {
      const node = toNode(parseFlowValue(m[1]));
      if (node) nodes.push(node);
    } catch { /* 跳过解析失败的条目 */ }
  }
  return nodes;
}

/* ---------- 通用 base64 节点串（v2rayN 等） ---------- */
function decodeBase64(s: string): string {
  const t = s.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(t)) return "";
  try {
    const bin = atob(t.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

function b64Json(s: string): any | null {
  try { return JSON.parse(decodeBase64(s)); } catch { return null; }
}

function parseUris(text: string): AirportNode[] {
  const nodes: AirportNode[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      if (line.startsWith("vmess://")) {
        const j = b64Json(line.slice(8));
        if (!j) continue;
        const net = String(j.net || "tcp");
        const opts: any = {
          name: cleanName(j.ps), type: "vmess", server: String(j.add || ""), port: Number(j.port),
          uuid: String(j.id || ""), alterId: Number(j.aid || 0), cipher: String(j.scy || "auto"),
          tls: j.tls === "tls", servername: String(j.sni || j.host || ""), network: net,
          "client-fingerprint": j.fp || "",
        };
        if (net === "ws") opts["ws-opts"] = { path: j.path || "/", headers: j.host ? { Host: j.host } : {} };
        const node = toNode(opts);
        if (node) nodes.push(node);
      } else if (line.startsWith("vless://")) {
        const u = new URL(line);
        const p = u.searchParams;
        const sec = p.get("security") || "";
        const net = p.get("type") || "tcp";
        const pbk = p.get("pbk") || "";
        const opts: any = {
          name: cleanName(decodeURIComponent(u.hash.slice(1))), type: "vless",
          server: u.hostname, port: Number(u.port || 443), uuid: u.username,
          flow: p.get("flow") || "", tls: sec === "tls" || sec === "reality",
          servername: p.get("sni") || p.get("host") || "", network: net,
          "client-fingerprint": p.get("fp") || "",
        };
        if (sec === "reality" && pbk) opts["reality-opts"] = { "public-key": pbk, "short-id": p.get("sid") || "" };
        if (net === "ws") opts["ws-opts"] = { path: p.get("path") || "/", headers: p.get("host") ? { Host: p.get("host") } : {} };
        const node = toNode(opts);
        if (node) nodes.push(node);
      } else if (line.startsWith("trojan://")) {
        const u = new URL(line);
        const p = u.searchParams;
        const net = p.get("type") || "tcp";
        const opts: any = {
          name: cleanName(decodeURIComponent(u.hash.slice(1))), type: "trojan",
          server: u.hostname, port: Number(u.port || 443), password: decodeURIComponent(u.username),
          sni: p.get("sni") || "", "skip-cert-verify": p.get("allowInsecure") === "1" || p.get("insecure") === "1",
          network: net, "client-fingerprint": p.get("fp") || "",
        };
        if (net === "ws") opts["ws-opts"] = { path: p.get("path") || "/", headers: p.get("host") ? { Host: p.get("host") } : {} };
        const node = toNode(opts);
        if (node) nodes.push(node);
      } else if (line.startsWith("ss://")) {
        let body = line.slice(5);
        let name = "";
        const hashAt = body.indexOf("#");
        if (hashAt >= 0) { name = cleanName(decodeURIComponent(body.slice(hashAt + 1))); body = body.slice(0, hashAt); }
        body = body.split("?")[0];
        let method = "", password = "", host = "", port = "";
        const at = body.lastIndexOf("@");
        if (at >= 0) {
          let left = body.slice(0, at);
          if (!left.includes(":")) left = decodeBase64(left);
          const [m, ...rest] = left.split(":");
          method = m; password = rest.join(":");
          const hp = body.slice(at + 1).split(":");
          host = hp[0]; port = hp[1] || "";
        } else {
          const dec = decodeBase64(body);
          if (!dec.includes("@")) continue;
          const [left, right] = dec.split("@");
          const [m, ...rest] = left.split(":");
          method = m; password = rest.join(":");
          const hp = right.split(":");
          host = hp[0]; port = hp[1] || "";
        }
        const node = toNode({ name, type: "ss", server: host, port: Number(port), cipher: method, password });
        if (node) nodes.push(node);
      } else if (line.startsWith("hysteria2://") || line.startsWith("hy2://")) {
        const u = new URL(line);
        const p = u.searchParams;
        const opts: any = {
          name: cleanName(decodeURIComponent(u.hash.slice(1))), type: "hysteria2",
          server: u.hostname, port: Number(u.port || 443), password: decodeURIComponent(u.username),
          sni: p.get("sni") || "", "skip-cert-verify": p.get("insecure") === "1",
          ports: p.get("mport") || "",
        };
        const node = toNode(opts);
        if (node) nodes.push(node);
      }
    } catch { /* 跳过解析失败的行 */ }
  }
  return nodes;
}

export function parseSubscription(text: string): AirportNode[] {
  const t = (text || "").trim();
  if (!t) throw new Error("订阅内容为空");
  if (/^\s*proxies\s*:/m.test(t)) {
    const nodes = parseClash(t);
    if (!nodes.length) throw new Error("Clash 订阅里没有可用节点（格式未识别或全部被过滤）");
    return nodes;
  }
  const decoded = decodeBase64(t);
  const body = /:\/\//.test(t) ? t : decoded;
  if (body && /(vmess|vless|trojan|ss|hysteria2|hy2):\/\//.test(body)) {
    const nodes = parseUris(body);
    if (!nodes.length) throw new Error("订阅里没有可用节点");
    return nodes;
  }
  throw new Error("订阅格式无法识别（支持 Clash YAML / 通用 base64 节点）");
}

/* ---------- 生成 mihomo（Clash Meta）配置 ---------- */
/** 订阅节点重名会破坏 mihomo 的代理名索引，这里统一生成唯一名称 */
export function mihomoNames(nodes: AirportNode[]): string[] {
  const used = new Map<string, number>();
  return nodes.map((n) => {
    const base = (n.name || "node").trim() || "node";
    const seen = used.get(base) || 0;
    used.set(base, seen + 1);
    return seen === 0 ? base : base + " #" + (seen + 1);
  });
}

/** 用全部节点生成 mihomo 配置（JSON 文本也是合法 YAML）；selectedName 放在 PROXY 组第一位即默认选中 */
export function buildMihomoConfig(
  nodes: AirportNode[],
  selectedName?: string,
  mixedPort: number = PROXY_PORT,
  controllerPort: number = 19090,
): string {
  const names = mihomoNames(nodes);
  const proxies = nodes.map((n, i) => {
    const o: any = { ...n.opts };
    o.name = names[i];
    o.type = n.type;
    o.server = n.server;
    o.port = n.port;
    return o;
  });
  const ordered = selectedName && names.includes(selectedName)
    ? [selectedName, ...names.filter((x) => x !== selectedName)]
    : names;
  const cfg = {
    "mixed-port": mixedPort,
    "allow-lan": false,
    "bind-address": "127.0.0.1",
    mode: "rule",
    "log-level": "warning",
    ipv6: false,
    // 与 Clash / Clash Meta 默认一致：延迟去掉握手开销（否则显示值会 1~3 秒）
    "unified-delay": true,
    "tcp-concurrent": true,
    "external-controller": "127.0.0.1:" + controllerPort,
    dns: {
      enable: true,
      ipv6: false,
      "enhanced-mode": "redir-host",
      "use-hosts": true,
      "default-nameserver": ["223.5.5.5", "119.29.29.29"],
      nameserver: ["223.5.5.5", "119.29.29.29"],
      "proxy-server-nameserver": ["223.5.5.5", "119.29.29.29"],
    },
    proxies,
    "proxy-groups": [{ name: "PROXY", type: "select", proxies: [...ordered, "DIRECT"] }],
    rules: ["MATCH,PROXY"],
  };
  return JSON.stringify(cfg, null, 1);
}

/* ---------- 生成 sing-box 出站 ---------- */
export function buildOutbound(n: AirportNode): any {
  const o = n.opts;
  const base: any = { tag: "proxy", server: n.server, server_port: n.port };
  const skip = o["skip-cert-verify"] === true;
  const sni = String(o.servername || o.sni || o["server-name"] || "");
  const fp = String(o["client-fingerprint"] || "");
  const net = String(o.network || "tcp");
  const ws = o["ws-opts"] || {};
  const transport = (): any | undefined => {
    if (net === "ws") return { type: "ws", path: ws.path || "/", headers: ws.headers || {} };
    if (net === "grpc") return { type: "grpc", service_name: (o["grpc-opts"] || {})["grpc-service-name"] || "" };
    if (net === "http" || net === "h2") return { type: "http", host: Array.isArray(ws.headers?.["Host"]) ? ws.headers.Host : (ws.headers?.Host ? [ws.headers.Host] : []) };
    return undefined;
  };

  switch (n.type) {
    case "vless": {
      const out: any = { ...base, type: "vless", uuid: o.uuid };
      if (o.flow) out.flow = o.flow;
      if (o.tls) {
        out.tls = { enabled: true, server_name: sni || n.server, insecure: skip };
        if (fp) out.tls.utls = { enabled: true, fingerprint: fp };
        if (o["reality-opts"]) {
          const r = o["reality-opts"];
          out.tls.reality = { enabled: true, public_key: r["public-key"], short_id: r["short-id"] || "" };
        }
      }
      const t = transport();
      if (t) out.transport = t;
      return out;
    }
    case "vmess": {
      const out: any = { ...base, type: "vmess", uuid: o.uuid, security: o.cipher || "auto", alter_id: Number(o.alterId || 0) };
      if (o.tls) {
        out.tls = { enabled: true, server_name: sni || n.server, insecure: skip };
        if (fp) out.tls.utls = { enabled: true, fingerprint: fp };
      }
      const t = transport();
      if (t) out.transport = t;
      return out;
    }
    case "trojan": {
      const out: any = { ...base, type: "trojan", password: o.password || "" };
      out.tls = { enabled: true, server_name: sni || n.server, insecure: skip };
      if (fp) out.tls.utls = { enabled: true, fingerprint: fp };
      const t = transport();
      if (t) out.transport = t;
      return out;
    }
    case "ss":
      return { ...base, type: "shadowsocks", method: o.cipher || o.method || "", password: o.password || "" };
    case "hysteria2": {
      const out: any = { ...base, type: "hysteria2", password: o.password || "" };
      out.tls = { enabled: true, server_name: sni || n.server, insecure: skip };
      const ports = String(o.ports || o.mport || "");
      if (ports && ports.includes("-")) {
        out.server_ports = [ports.replace("-", ":")];
        out.hop_interval = "30s";
      }
      return out;
    }
    default:
      throw new Error("不支持的节点类型：" + n.type);
  }
}

export function buildSingBoxConfig(n: AirportNode, port: number = PROXY_PORT): any {
  return {
    log: { level: "warn", timestamp: true },
    // 安卓上的 sing-box 子进程解析域名会失败（读不到系统 DNS），这里统一走阿里 DoH（IP 直连，无需域名解析）
    dns: {
      servers: [
        { type: "https", tag: "doh-ali", server: "223.5.5.5", server_port: 443, path: "/dns-query" },
        { type: "udp", tag: "udp-ali", server: "223.5.5.5", server_port: 53 },
      ],
      final: "doh-ali",
    },
    inbounds: [{ type: "mixed", tag: "mixed-in", listen: "127.0.0.1", listen_port: port }],
    outbounds: [buildOutbound(n)],
    route: { final: "proxy", default_domain_resolver: "doh-ali" },
  };
}
