// Copied from the Lavra checker: strangers choose these URLs, so none may reach a private network.
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const TIMEOUT_MS = 8000;

/**
 * `ok`          the URL served bytes
 * `missing`     the URL definitively serves no card (404 etc, or not a public web URL)
 * `unavailable` we could not find out (timeout, DNS failure, 5xx, 429, ...)
 */
export type CardFetch =
  | { kind: 'ok'; status: number; sha256: string; bytes: Buffer }
  | { kind: 'missing'; reason: string }
  | { kind: 'unavailable'; reason: string };

export type FetchCard = (url: string) => Promise<CardFetch>;

// Card URLs are chosen by strangers: never let one reach our own network.
const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2002::', 16]] as const) blocked.addSubnet(net, bits, 'ipv6');

export const isPublicAddress = (ip: string) => !blocked.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

class Blocked extends Error {}

// Resolve and validate in the same step the socket uses, so DNS rebinding cannot slip past.
const safeLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 4);
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad) return callback(new Blocked(`${hostname} resolves to a non-public address`), '', 4);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

const MAX_BYTES = 1_000_000;

function get(url: URL, signal: AbortSignal): Promise<{ status: number; location?: string; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, { signal, lookup: safeLookup, headers: { accept: 'application/json, */*', 'accept-encoding': 'identity', 'user-agent': 'lavra-checker' } }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BYTES) req.destroy(new Blocked(`card is larger than ${MAX_BYTES} bytes`));
        else chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location, bytes: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

export function createCardFetcher({ timeoutMs = TIMEOUT_MS } = {}): FetchCard {
  return async (raw) => {
    const signal = AbortSignal.timeout(timeoutMs);
    let url: URL;
    try { url = new URL(raw); } catch { return { kind: 'missing', reason: 'agent_uri is not a URL' }; }
    try {
      for (let hop = 0; hop < 5; hop++) {
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return { kind: 'missing', reason: `unsupported URL scheme ${url.protocol}` };
        const host = url.hostname.replace(/^\[|\]$/g, '');
        if (isIP(host) && !isPublicAddress(host)) return { kind: 'missing', reason: 'card URL points at a non-public address' };
        const res = await get(url, signal);
        if (res.status >= 300 && res.status < 400 && res.location) { url = new URL(res.location, url); continue; }
        if (res.status === 200) return { kind: 'ok', status: 200, bytes: res.bytes, sha256: createHash('sha256').update(res.bytes).digest('hex') };
        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) return { kind: 'missing', reason: `card URL returned HTTP ${res.status}` };
        return { kind: 'unavailable', reason: `card URL returned HTTP ${res.status}` };
      }
      return { kind: 'unavailable', reason: 'too many redirects' };
    } catch (e) {
      const err = e as Error & { cause?: Error };
      const blockedError = [err, err.cause].find((x) => x instanceof Blocked);
      if (blockedError) return { kind: 'missing', reason: blockedError.message };
      return { kind: 'unavailable', reason: signal.aborted ? `card URL timed out after ${timeoutMs} ms` : `card URL unreachable: ${err.message}` };
    }
  };
}
