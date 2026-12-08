// check <agentId> [--pay-to <account>]
// review --repo <url> [--commit <sha>] [--checkout <dir>]
// buy <agentId> --id <requestId> [--body <json>] [--query <text>] [--pause-seconds <n>]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { dataDir, lavraUrl } from './config.ts';
import { lavraClient } from './lavra.ts';
import { pay } from './pay.ts';
import { latestCommit, reviewChange } from './review.ts';
import { loadSellers, sellerMax } from './sellers.ts';
import { liveDeps } from './setup.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'pay-to': { type: 'string' }, repo: { type: 'string' }, commit: { type: 'string' }, checkout: { type: 'string' },
    id: { type: 'string' }, body: { type: 'string' }, query: { type: 'string' }, 'pause-seconds': { type: 'string' },
  },
});
const [command, agentId] = positionals;
const print = (v: unknown) => console.log(JSON.stringify(v, null, 2));

if (command === 'check' && agentId) print(await lavraClient(lavraUrl())(agentId, values['pay-to']));
else if (command === 'log') console.log(readFileSync(join(dataDir(), 'decisions.jsonl'), 'utf8'));
else if (command === 'review' && values.repo) {
  const result = await reviewChange(values.repo, values.commit ?? latestCommit(values.repo), liveDeps(), values.checkout);
  print(result);
  process.exitCode = result.purchase && !['delivered', 'replayed'].includes(result.purchase.outcome) ? 1 : 0;
} else if (command === 'buy' && agentId && values.id) {
  const seller = loadSellers().find((s) => s.agentId === agentId);
  if (!seller) throw new Error(`agent ${agentId} is not an approved seller (see sellers.json)`);
  const deps = liveDeps();
  const pause = Number(values['pause-seconds'] ?? 0);
  if (pause > 0) deps.beforeSettle = () => { console.error(`signed, not sent. Waiting ${pause}s before the re-check...`); return new Promise((r) => setTimeout(r, pause * 1000)); };
  const result = await pay({
    requestId: values.id, agentId, url: seller.url + (values.query ?? ''), method: seller.method, sponsored: seller.sponsored,
    sellerMax: sellerMax(seller), payouts: seller.payouts, secondOpinion: true, body: values.body ? JSON.parse(values.body) : undefined,
  }, deps);
  print(result);
  process.exitCode = ['delivered', 'replayed'].includes(result.outcome) ? 0 : 1;
} else {
  console.error('usage: check <agentId> | review --repo <url> | buy <agentId> --id <requestId> | log');
  process.exitCode = 64;
}
