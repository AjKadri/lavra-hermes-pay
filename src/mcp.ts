/** MCP server for Hermes. The model can ask; only the code in pay.ts can decide to spend. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { dataDir, lavraUrl } from './config.ts';
import { findReviewers } from './discover.ts';
import { lavraClient } from './lavra.ts';
import { pay } from './pay.ts';
import { latestCommit, reviewChange } from './review.ts';
import { loadSellers, sellerMax } from './sellers.ts';
import { liveDeps } from './setup.ts';

const server = new McpServer({ name: 'lavra-pay', version: '0.1.0' });
const reply = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 2) }] });
const readOnly = { readOnlyHint: true };

server.registerTool('lavra_check', {
  description: 'Is this Concordium testnet agent safe to pay? Returns pass, pass-with-warnings, fail or unknown with reasons. Spends nothing.',
  inputSchema: { agent: z.string().max(200), payTo: z.string().max(60).optional() },
  annotations: readOnly,
}, async ({ agent, payTo }) => reply(await lavraClient(lavraUrl())(agent, payTo)));

server.registerTool('find_reviewers', {
  description: 'List code-review agents found in the testnet registry. Spends nothing.',
  inputSchema: {},
  annotations: readOnly,
}, async () => reply(await findReviewers(dataDir())));

server.registerTool('review_change', {
  description: 'Have the latest (or a given) commit of a public repo reviewed by an approved, checked reviewer. SPENDS testnet CCD under hard caps. Safe to retry: one commit is paid once.',
  inputSchema: { repo: z.string().max(200), commit: z.string().regex(/^[0-9a-f]{40}$/).optional(), checkout: z.string().max(300).optional() },
}, async ({ repo, commit, checkout }) => reply(await reviewChange(repo, commit ?? latestCommit(repo), liveDeps(), checkout)));

server.registerTool('buy', {
  description: 'Pay an owner-approved seller over x402. SPENDS testnet CCD under hard caps. requestId identifies the purchase: reuse it to retry without paying twice.',
  inputSchema: { agentId: z.string().regex(/^\d{1,18}$/), requestId: z.string().regex(/^[\w.-]{6,100}$/), body: z.record(z.string(), z.unknown()).optional() },
}, async ({ agentId, requestId, body }) => {
  const seller = loadSellers().find((s) => s.agentId === agentId);
  if (!seller) return reply({ outcome: 'refused', reason: `agent ${agentId} is not an owner-approved seller` });
  return reply(await pay({ requestId, agentId, url: seller.url, method: seller.method, sponsored: seller.sponsored, sellerMax: sellerMax(seller), payouts: seller.payouts, secondOpinion: true, body }, liveDeps()));
});

server.registerTool('decision_log', {
  description: 'The last decisions, payments, receipts and alerts.',
  inputSchema: { lines: z.number().int().min(1).max(200).optional() },
  annotations: readOnly,
}, async ({ lines }) => {
  let text = '';
  try { text = readFileSync(join(dataDir(), 'decisions.jsonl'), 'utf8').trim().split('\n').slice(-(lines ?? 30)).join('\n'); } catch { text = 'no decisions yet'; }
  return { content: [{ type: 'text' as const, text }] };
});

await server.connect(new StdioServerTransport());
