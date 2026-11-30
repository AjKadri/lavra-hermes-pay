/**
 * Finds code-review agents in the testnet registry.
 *
 * `search_agents` only matches addresses and card links, not what a card says (searching "APIX Verifier"
 * finds nothing), so we also list the registry and read the cards. Search hits and card matches are all candidates.
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCardFetcher } from './card.ts';
import { INDEXER_URL, MCP_URL, NETWORK } from './config.ts';

export interface Candidate { agentId: string; name: string; foundBy: string[] }

/** A card that offers to review, audit or verify code, in either word order and within one sentence. */
const THING = '(code|codebase|repositor\\w*|repo|source|skill|script|smart contract)s?';
const ACT = '(review|audit|verif|scan|inspect)\\w*';
export const offersCodeReview = (text: string) => new RegExp(`\\b${THING}\\b[^.]{0,40}?\\b${ACT}|\\b${ACT}\\b[^.]{0,40}?\\b${THING}\\b`, 'i').test(text);
const QUERIES = ['review', 'verif', 'code', 'audit'];

async function search(q: string): Promise<string[]> {
  const res = await fetch(MCP_URL, {
    method: 'POST', signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_agents', arguments: { network: NETWORK, q, limit: 200 } } }),
  });
  const reply = JSON.parse(((await res.json()) as any).result.content[0].text);
  if (reply.network !== NETWORK) throw new Error('search answered for another network');
  return reply.agents.map((a: any) => String(a.token_id));
}

async function listAll(): Promise<any[]> {
  const all = new Map<string, any>();
  for (let offset = 0; offset < 20_000; offset += 500) {
    const res = await fetch(`${INDEXER_URL}/agents?network=${NETWORK}&limit=500&offset=${offset}`, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`indexer answered HTTP ${res.status}`);
    const page = ((await res.json()) as any).agents as any[];
    for (const a of page) all.set(String(a.token_id), a);
    if (page.length < 500) break;
  }
  return [...all.values()];
}

const fetchCard = createCardFetcher();

/** Card text is untrusted: it is only pattern-matched, never followed. */
async function readCard(url: string): Promise<{ name: string; text: string } | null> {
  const got = await fetchCard(url);
  if (got.kind !== 'ok') return null;
  try {
    const card = JSON.parse(got.bytes.toString('utf8'));
    const skills = (card.skills ?? []).map((s: any) => `${s.name} ${s.description}`).join(' ');
    return { name: String(card.name ?? '').slice(0, 80), text: `${card.name}. ${card.description}. ${skills}`.slice(0, 1500) };
  } catch { return null; }
}

const keyOf = (a: any) => createHash('sha256').update(`${a.agent_uri}|${a.metadata_hash_hex}`).digest('hex');

export async function findReviewers(dir: string): Promise<Candidate[]> {
  const cacheFile = join(dir, 'cards-cache.json');
  let cache: Record<string, { name: string; text: string }> = {};
  try { cache = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { /* first run */ }

  const found = new Map<string, Candidate>();
  const add = (agentId: string, name: string, how: string) => {
    const c = found.get(agentId) ?? { agentId, name, foundBy: [] };
    c.name ||= name;
    if (!c.foundBy.includes(how)) c.foundBy.push(how);
    found.set(agentId, c);
  };

  const agents = await listAll();
  const withCard = agents.filter((a) => a.agent_uri);
  for (let i = 0; i < withCard.length; i += 25) {
    await Promise.all(withCard.slice(i, i + 25).map(async (a) => {
      const key = keyOf(a);
      if (!cache[key]) {
        const card = await readCard(a.agent_uri);
        if (!card) return;
        cache[key] = card;
      }
      if (offersCodeReview(cache[key].text)) add(String(a.token_id), cache[key].name, 'card text');
    }));
  }
  // Every registry search hit is a candidate too, whether or not it really reviews code: all get checked.
  const names = new Map(withCard.map((a) => [String(a.token_id), cache[keyOf(a)]?.name ?? '']));
  for (const q of QUERIES) for (const id of await search(q)) add(id, names.get(id) ?? '', `search_agents "${q}"`);
  writeFileSync(cacheFile, JSON.stringify(cache), { mode: 0o600 });
  return [...found.values()].sort((a, b) => Number(a.agentId) - Number(b.agentId));
}
