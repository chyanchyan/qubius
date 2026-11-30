import dns from "node:dns";
import { isIP } from "node:net";

/**
 * 出站地址安全校验（SSRF 防护）。
 *
 * 服务端会按用户填写的接口地址、推送订阅地址发起请求；这些地址必须落在公网，
 * 否则恶意地址可以借服务端访问本机管理端口、内网服务或云厂商元数据。
 * 这里只做「是否允许发起」的判定，不负责代理和连接本身。
 *
 * 残余风险（DNS TOCTOU）：这里解析一次、底层 fetch / web-push 连接时还会再解析
 * 一次，理论上两次之间 DNS 可能被换成内网地址。现有 fetch 和 web-push 接口无法
 * 传入已固定的 IP，故本轮只能在发送前再做一次解析来缩小窗口，不能彻底消除；
 * 彻底修复需要改用能锁定解析结果的连接层（例如自定义 dispatcher / agent）。
 */

/** 解析结果的地址部分；family 等额外字段会被忽略。 */
export interface ResolvedAddress {
  address: string;
}

/** 域名解析注入点：生产用 dns.promises.lookup，测试注入固定结果避免真实 DNS。 */
export type AddressResolver = (host: string) => Promise<ReadonlyArray<ResolvedAddress>>;

export const defaultAddressResolver: AddressResolver = (host) =>
  dns.promises.lookup(host, { all: true, verbatim: true });

export interface OutboundUrlOptions {
  /** 允许本机/内网（本地模型代理场景）；链路本地、组播、保留段、云元数据永远拒绝。 */
  allowPrivate?: boolean;
  resolver?: AddressResolver;
}

/** 地址不可用等用户可修正的错误；message 可直接展示。 */
export class OutboundUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundUrlError";
  }
}

/** 私网/回环被拒绝时的文案：提示可以用环境变量放行本地模型代理。 */
export const OUTBOUND_BLOCKED_MESSAGE =
  "接口地址指向本机或内网，已拒绝；如确实使用本地模型代理，请设置 QUBIUS_UPSTREAM_ALLOW_PRIVATE=1";

/** 链路本地/组播/保留段/云元数据：无论是否放行内网都拒绝，不提示放行开关。 */
export const OUTBOUND_ALWAYS_BLOCKED_MESSAGE =
  "接口地址指向链路本地、组播、保留段或云元数据地址，已拒绝";

const OUTBOUND_RESOLVE_FAILED_MESSAGE = "接口地址无法解析，已拒绝";

/** 单个地址的拦截原因：permanent 永远拒绝，private 可用 allowPrivate 放行。 */
type AddressVerdict = "permanent" | "private";

/** QUBIUS_UPSTREAM_ALLOW_PRIVATE=1/true/yes 时放行本机/内网（默认不放行）。 */
export function allowPrivateUpstream(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.QUBIUS_UPSTREAM_ALLOW_PRIVATE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/** URL.hostname 对 IPv6 会带方括号，判定前去掉。 */
export function stripHostBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** localhost / *.localhost 当作本机；是否放行由调用方的 allowPrivate 决定。 */
export function isLocalHostname(host: string): boolean {
  const lower = host.toLowerCase().replace(/\.$/, "");
  return lower === "localhost" || lower.endsWith(".localhost");
}

/**
 * 单个 IP 是否应被拒绝。
 * 默认拒绝私有、回环、链路本地、组播、保留段；allowPrivate 只放行私有/回环，
 * 链路本地（169.254/16、fe80::/10）、组播、保留段永远拒绝。
 */
export function isBlockedAddress(
  ip: string,
  options: { allowPrivate?: boolean } = {},
): boolean {
  return addressVerdict(ip, options.allowPrivate === true) !== undefined;
}

/** 一组解析结果里只要有一个不可用就拒绝；空列表按解析失败处理。 */
export function isBlockedAddressList(
  addresses: ReadonlyArray<ResolvedAddress>,
  options: { allowPrivate?: boolean } = {},
): boolean {
  return addressListVerdict(addresses, options.allowPrivate === true) !== undefined;
}

/**
 * 校验 URL 是否可以发起出站请求。域名会解析全部地址并逐个判定，
 * 解析失败按不安全处理。错误文案中文、不包含内部 DNS 细节。
 */
export async function assertOutboundUrlAllowed(
  input: string | URL,
  options: OutboundUrlOptions = {},
): Promise<void> {
  let url: URL;
  try {
    url = typeof input === "string" ? new URL(input) : input;
  } catch {
    throw new OutboundUrlError("接口地址不是有效的 URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OutboundUrlError("接口地址只支持 http 或 https");
  }
  const host = stripHostBrackets(url.hostname);
  if (!host) throw new OutboundUrlError("接口地址缺少主机名");

  const allowPrivate = options.allowPrivate === true;

  // localhost 是最常见的本地代理写法；放行内网时直接允许，不再尝试 DNS。
  if (isLocalHostname(host)) {
    if (allowPrivate) return;
    throw new OutboundUrlError(OUTBOUND_BLOCKED_MESSAGE);
  }
  if (isIP(host)) {
    throwForVerdict(addressVerdict(host, allowPrivate));
    return;
  }

  const resolver = options.resolver ?? defaultAddressResolver;
  let addresses: ReadonlyArray<ResolvedAddress>;
  try {
    addresses = await resolver(host);
  } catch {
    throw new OutboundUrlError(OUTBOUND_RESOLVE_FAILED_MESSAGE);
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new OutboundUrlError(OUTBOUND_RESOLVE_FAILED_MESSAGE);
  }
  throwForVerdict(addressListVerdict(addresses, allowPrivate));
}

function throwForVerdict(verdict: AddressVerdict | undefined): void {
  if (verdict === "permanent") throw new OutboundUrlError(OUTBOUND_ALWAYS_BLOCKED_MESSAGE);
  if (verdict === "private") throw new OutboundUrlError(OUTBOUND_BLOCKED_MESSAGE);
}

/** 任意一个地址永久拒绝就优先返回 permanent；否则有私网就返回 private。 */
function addressListVerdict(
  addresses: ReadonlyArray<ResolvedAddress>,
  allowPrivate: boolean,
): AddressVerdict | undefined {
  if (!Array.isArray(addresses) || addresses.length === 0) return "permanent";
  let verdict: AddressVerdict | undefined;
  for (const item of addresses) {
    const address = typeof item?.address === "string" ? item.address : "";
    const current: AddressVerdict | undefined = address
      ? addressVerdict(address, allowPrivate)
      : "permanent";
    if (current === "permanent") return "permanent";
    if (current === "private") verdict = "private";
  }
  return verdict;
}

function addressVerdict(ip: string, allowPrivate: boolean): AddressVerdict | undefined {
  const parsed = parseIp(ip);
  if (!parsed) return "permanent";
  return parsed.family === 4
    ? verdictV4(parsed.bytes, allowPrivate)
    : verdictV6(parsed.bytes, allowPrivate);
}

interface ParsedAddress {
  family: 4 | 6;
  bytes: number[];
}

function parseIp(input: string): ParsedAddress | undefined {
  let ip = stripHostBrackets(input.trim());
  // fe80::1%eth0 这类带 zone 的地址只取地址部分。
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  const family = isIP(ip);
  if (family === 4) {
    return { family: 4, bytes: ip.split(".").map((part) => Number(part)) };
  }
  if (family === 6) {
    const bytes = parseIpv6(ip);
    if (bytes) return { family: 6, bytes };
  }
  return undefined;
}

function parseIpv6(ip: string): number[] | undefined {
  let text = ip;
  // 结尾是 IPv4（例如 ::ffff:127.0.0.1）时先换算成两个 hextet。
  const embedded = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (embedded) {
    if (isIP(embedded[1]) !== 4) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = embedded[1].split(".").map(Number);
    text = `${text.slice(0, text.length - embedded[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const parts = text.split("::");
  if (parts.length > 2) return undefined;
  const leftRaw = parts[0] ?? "";
  const rightRaw = parts.length === 2 ? (parts[1] ?? "") : undefined;
  const left = leftRaw ? leftRaw.split(":") : [];
  const right = rightRaw ? rightRaw.split(":") : [];
  let groups: string[];
  if (rightRaw !== undefined) {
    const missing = 8 - left.length - right.length;
    if (missing < 1) return undefined;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8) return undefined;
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return undefined;
    const value = Number.parseInt(group, 16);
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  return bytes;
}

function allZero(bytes: number[], start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    if (bytes[index] !== 0) return false;
  }
  return true;
}

function verdictV4(bytes: number[], allowPrivate: boolean): AddressVerdict | undefined {
  const [a = 0, b = 0, c = 0] = bytes;
  // 永久拒绝：本网络 0/8、链路本地 169.254/16（云元数据）、组播 224/4、
  // 保留/广播 240/4，以及 IETF 保留/文档/6to4 中继段。
  if (a === 0) return "permanent";
  if (a === 169 && b === 254) return "permanent";
  if (a >= 224) return "permanent";
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return "permanent";
  if (a === 192 && b === 88 && c === 99) return "permanent";
  if (a === 198 && b === 51 && c === 100) return "permanent";
  if (a === 203 && b === 0 && c === 113) return "permanent";
  // 云厂商元数据不一定落在链路本地：阿里云用 100.100.100.200（CGNAT 段内），
  // 必须在 allowPrivate 之前拒绝，否则放行内网时会连到元数据服务。
  if (a === 100 && b === 100 && c === 100 && bytes[3] === 200) return "permanent";
  if (allowPrivate) return undefined;
  // 私有/回环/CGNAT/基准测试段：allowPrivate 时放行。
  if (a === 10) return "private";
  if (a === 127) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 198 && (b === 18 || b === 19)) return "private";
  return undefined;
}

function verdictV6(bytes: number[], allowPrivate: boolean): AddressVerdict | undefined {
  // IPv4 映射 ::ffff:0:0/96：末 4 字节按 IPv4 判定。
  if (allZero(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return verdictV4(bytes.slice(12), allowPrivate);
  }
  // IPv4-translated ::ffff:0:0:0/96：前 8 字节为 0、第 9-10 字节为 ff，末 4 字节是 IPv4。
  if (allZero(bytes, 0, 8) && bytes[8] === 0xff && bytes[9] === 0xff
    && bytes[10] === 0 && bytes[11] === 0) {
    return verdictV4(bytes.slice(12), allowPrivate);
  }
  // NAT64 64:ff9b::/96：末 4 字节按 IPv4 判定，防止嵌入内网/元数据地址。
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b
    && allZero(bytes, 4, 12)) {
    return verdictV4(bytes.slice(12), allowPrivate);
  }
  // :: 未指定地址永远拒绝；::1 回环可用 allowPrivate 放行。
  if (allZero(bytes, 0, 15)) {
    if (bytes[15] === 1) return allowPrivate ? undefined : "private";
    return "permanent";
  }
  // 已废弃的 IPv4 兼容地址（前 12 字节为 0）同样按 IPv4 规则判定。
  if (allZero(bytes, 0, 12)) {
    return verdictV4(bytes.slice(12), allowPrivate);
  }
  // 已废弃的 6to4 2002::/16：第 3-6 字节是内嵌 IPv4，按 IPv4 规则判定，
  // 防止 2002:a9fe:a9fe:: 之类绕过元数据/内网拦截。
  if (bytes[0] === 0x20 && bytes[1] === 0x02) {
    return verdictV4(bytes.slice(2, 6), allowPrivate);
  }
  // 链路本地 fe80::/10 与组播 ff00::/8 永远拒绝。
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return "permanent";
  if (bytes[0] === 0xff) return "permanent";
  // AWS IMDS IPv6：fd00:ec2::254 落在 ULA 段内，必须在 allowPrivate 之前拒绝。
  if (
    bytes[0] === 0xfd && bytes[1] === 0x00 && bytes[2] === 0x0e && bytes[3] === 0xc2
    && allZero(bytes, 4, 14) && bytes[14] === 0x02 && bytes[15] === 0x54
  ) return "permanent";
  // 唯一本地地址 fc00::/7 视为私有。
  if ((bytes[0] & 0xfe) === 0xfc) return allowPrivate ? undefined : "private";
  return undefined;
}
