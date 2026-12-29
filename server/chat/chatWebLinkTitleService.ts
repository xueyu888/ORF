import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import iconv from "iconv-lite";
import { parseWebTitleUrl, webLinkTitleTimeoutMs, type ChatWebLinkTitle } from "@orf/contracts/domain/chatWebLinkTitle";

const maxHtmlBytes = 512 * 1024;
const maxRedirects = 3;

const blockedIpv4Addresses = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blockedIpv4Addresses.addSubnet(network, prefix, "ipv4");
}
// Keep IPv6 rules in a separate BlockList: Node's BlockList maps IPv4 checks onto
// ::ffff:0:0/96, so combining both families would block every public IPv4 address.
const blockedIpv6Addresses = new BlockList();
for (const [network, prefix] of [
  ["::", 96],
  ["::ffff:0:0", 96],
  ["::ffff:0:0:0", 96],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 32],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blockedIpv6Addresses.addSubnet(network, prefix, "ipv6");
}

export function isBlockedWebLinkAddress(address: string, family: number) {
  if (family === 4) return blockedIpv4Addresses.check(address, "ipv4");
  if (family === 6) return blockedIpv6Addresses.check(address, "ipv6");
  return true;
}

type PageResponse =
  | { kind: "html"; body: Buffer; contentType: string }
  | { kind: "redirect"; location: string };

function normalizeLookupHostname(hostname: string) {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

async function publicAddressFor(hostname: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const lookupHost = normalizeLookupHostname(hostname);
  const addresses = await Promise.race([
    lookup(lookupHost, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
  ]);
  if (
    addresses.length === 0 ||
    addresses.some(({ address, family }) => isBlockedWebLinkAddress(address, family))
  ) {
    throw new Error("Web title URL does not resolve to a public address");
  }
  return addresses[0];
}

async function requestPage(url: URL, signal: AbortSignal): Promise<PageResponse> {
  const address = await publicAddressFor(url.hostname, signal);
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  const serverNameCandidate = normalizeLookupHostname(url.hostname);

  return new Promise((resolve, reject) => {
    const outgoing = request({
      agent: false,
      headers: {
        Accept: "text/html,application/xhtml+xml;q=0.9",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        Host: url.host,
        "User-Agent": "ORF-Web-Title/1.0",
      },
      hostname: address.address,
      method: "GET",
      path: `${url.pathname}${url.search}`,
      port: url.port || (url.protocol === "https:" ? 443 : 80),
      servername: url.protocol === "https:" && isIP(serverNameCandidate) === 0 ? serverNameCandidate : undefined,
      signal,
    }, (response) => {
      const statusCode = response.statusCode ?? 0;
      const location = response.headers.location;
      if (statusCode >= 300 && statusCode < 400 && location) {
        response.destroy();
        resolve({ kind: "redirect", location });
        return;
      }
      if (statusCode < 200 || statusCode >= 300) {
        response.destroy();
        reject(new Error(`Web title request failed with status ${statusCode}`));
        return;
      }

      const contentType = String(response.headers["content-type"] ?? "");
      if (!/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu.test(contentType)) {
        response.destroy();
        reject(new Error("Web title response is not HTML"));
        return;
      }

      const chunks: Buffer[] = [];
      let receivedBytes = 0;
      let tagTail = "";
      response.on("data", (chunk: Buffer) => {
        receivedBytes += chunk.length;
        if (receivedBytes > maxHtmlBytes) {
          response.destroy(new Error("Web title response is too large"));
          return;
        }
        chunks.push(chunk);
        const tagScan = `${tagTail}${chunk.toString("latin1")}`;
        if (/<\/head\s*>/iu.test(tagScan)) {
          const body = Buffer.concat(chunks);
          response.destroy();
          resolve({ body, contentType, kind: "html" });
          return;
        }
        tagTail = tagScan.slice(-16);
      });
      response.once("end", () => resolve({
        body: Buffer.concat(chunks),
        contentType,
        kind: "html",
      }));
      response.once("error", reject);
    });
    outgoing.once("error", reject);
    outgoing.end();
  });
}

async function loadHtml(initialUrl: string) {
  const signal = AbortSignal.timeout(webLinkTitleTimeoutMs);
  let url = parseWebTitleUrl(initialUrl);
  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    if (!url) throw new Error("Unsupported web title URL");
    const response = await requestPage(url, signal);
    if (response.kind === "html") {
      return { ...response, url };
    }
    if (redirectCount === maxRedirects) {
      throw new Error("Web title request redirected too many times");
    }
    url = parseWebTitleUrl(response.location, url);
  }
  throw new Error("Web title could not be loaded");
}

function pageEncoding(contentType: string, body: Buffer) {
  const headerCharset = contentType.match(/charset\s*=\s*["']?([^;\s"']+)/iu)?.[1];
  const head = body.subarray(0, 8_192).toString("latin1");
  const metaCharset = head.match(/<meta\b[^>]*charset\s*=\s*["']?([^\s"'/>]+)/iu)?.[1]
    ?? head.match(/<meta\b[^>]*content\s*=\s*["'][^"']*charset\s*=\s*([^\s;"']+)/iu)?.[1];
  const encoding = headerCharset ?? metaCharset ?? "utf-8";
  return iconv.encodingExists(encoding) ? encoding : "utf-8";
}

function decodeHtmlEntities(value: string) {
  const namedEntities: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: "\"",
  };
  return value.replace(/&(?:#(\d+)|#x([\da-f]+)|([a-z]+));/giu, (entity, decimal, hexadecimal, named) => {
    const codePoint = decimal ? Number(decimal) : hexadecimal ? Number.parseInt(hexadecimal, 16) : null;
    if (codePoint !== null) {
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return entity;
      }
    }
    return namedEntities[String(named).toLowerCase()] ?? entity;
  });
}

function cleanText(value: string | undefined, maxLength: number) {
  if (!value) return null;
  const text = decodeHtmlEntities(value)
    .replace(/<[^>]*>/gu, " ")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return text ? text.slice(0, maxLength) : null;
}

function tagAttributes(source: string) {
  const attributes = new Map<string, string>();
  const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gu;
  for (const match of source.matchAll(attributePattern)) {
    attributes.set(match[1].toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

function pageTitle(html: string, url: URL): ChatWebLinkTitle {
  const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/iu)?.[1] ?? html.slice(0, 192_000);
  const metadata = new Map<string, string>();
  for (const match of head.matchAll(/<meta\b([^>]*)>/giu)) {
    const attributes = tagAttributes(match[1]);
    const key = (attributes.get("property") ?? attributes.get("name") ?? "").toLowerCase();
    const content = attributes.get("content");
    if (key && content && !metadata.has(key)) metadata.set(key, content);
  }

  const title = cleanText(
    metadata.get("og:title") ?? metadata.get("twitter:title") ?? head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu)?.[1],
    240,
  );
  if (!title) throw new Error("Web page has no title");
  return { title, url: url.href };
}

export async function loadChatWebLinkTitle(url: string): Promise<ChatWebLinkTitle> {
  const page = await loadHtml(url);
  const html = iconv.decode(page.body, pageEncoding(page.contentType, page.body));
  return pageTitle(html, page.url);
}
