// Requests to an address a visitor gave. On a Sprite, an unguarded one could reach the connector gateway
// (sprite.internal), which needs no key.
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

export class BlockedUrl extends Error {}

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(address, prefix, "ipv4");
const global6 = new net.BlockList();
global6.addSubnet("2000::", 3, "ipv6");
const blocked6 = new net.BlockList();
for (const [address, prefix] of [["2001::", 32], ["2001:db8::", 32], ["2002::", 16]] as const) blocked6.addSubnet(address, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  return family === 6 && global6.check(address, "ipv6") && !blocked6.check(address, "ipv6");
}

/** `local` lets a server on this same machine through, such as Ollama: only when nobody else can reach the app. */
export function parseBaseUrl(input: string, local: boolean): URL {
  const url = URL.parse(input);
  if (!url) throw new BlockedUrl("That is not an address");
  if (url.username || url.password) throw new BlockedUrl("Leave the user name and password out of the address");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (local && ["localhost", "127.0.0.1"].includes(host)) return url;
  if (url.protocol !== "https:" || url.port) throw new BlockedUrl("The address has to start with https:// and have no port");
  const named = host.includes(".") && !/\.(internal|local|localhost|lan|home|arpa|flycast)$/.test(host);
  if (net.isIP(host) ? !isPublicAddress(host) : !named) throw new BlockedUrl("That address is not public");
  return url;
}

// Looked at when the connection is made, so that a name cannot answer one thing now and another thing then.
const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, found) => {
    if (error) return callback(error, "", 4);
    const list = found as dns.LookupAddress[];
    if (!list.length || list.some((entry) => !isPublicAddress(entry.address))) return callback(new BlockedUrl("That address is not public"), "", 4);
    if ((options as { all?: boolean }).all) return (callback as (e: null, a: dns.LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
};

export interface Sent {
  status: number;
  text: string;
}

/** Follows no redirect: that would take the key along. */
export function send(url: URL, { method = "GET", headers = {}, body, local = false, trusted = false, timeoutMs = 300_000, signal }: { method?: string; headers?: Record<string, string>; body?: string; local?: boolean; trusted?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Sent> {
  const near = trusted || (local && ["localhost", "127.0.0.1"].includes(url.hostname));
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http).request(
      url,
      { method, headers, agent: false, signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]), ...(near ? {} : { lookup: publicLookup }) },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 10_000_000) request.destroy(new Error("The answer is too large"));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    request.on("error", reject);
    request.end(body);
  });
}
