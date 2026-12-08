// The failure cases, with a fake seller, chain and checker. No network, no keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { CAIP2, ccdToMicro } from '../src/config.ts';
import { lavraClient, type Report, type Verdict } from '../src/lavra.ts';
import { openLedger } from '../src/ledger.ts';
import { pay, type PayDeps, type Purchase } from '../src/pay.ts';

const PAYER = '3'.repeat(50), SELLER = '4'.repeat(50), OTHER = '5'.repeat(50);
const HASH = 'cd'.repeat(32);

const report = (verdict: Verdict = 'pass', card = 'aa', checks?: Report['checks']): Report => ({
  verdict, network: 'testnet', checkedAt: new Date().toISOString(),
  checks: checks ?? (verdict === 'pass' ? [] : [{ id: 'active', result: verdict === 'fail' ? 'fail' : 'warning', reason: `mock ${verdict}`, evidence: null }]),
  agent: { tokenId: '9', owner: SELLER, wallet: SELLER, cardSha256: card },
});

interface World {
  reports?: Report[];            // one per check call; the last repeats
  payTos?: string[];             // one per unpaid quote; the last repeats
  amount?: string;
  send?: 'ok' | 'timeout' | 'reject' | 'timeout-then-ok';
  chain?: 'paid' | 'never' | 'nonce-used';
  caps?: { per: string; day: string };
}

function world(w: World = {}) {
  const counts = { signed: 0, sent: 0, checks: 0, quotes: 0 };
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const next = <T>(list: T[], i: number) => list[Math.min(i, list.length - 1)];
  const ledger = openLedger(mkdtempSync(join(tmpdir(), 'pay-')), () => new Date(clock));
  const fetchFake = (async (_url: any, init: any) => {
    if (!init?.headers?.['PAYMENT-SIGNATURE']) {
      const required: any = { x402Version: 2, resource: { url: 'https://seller.test/x' }, accepts: [{ scheme: 'exact', network: CAIP2, asset: 'CCD', amount: w.amount ?? '1000000', payTo: next(w.payTos ?? [SELLER], counts.quotes++), maxTimeoutSeconds: 300, extra: { feePayer: OTHER } }] };
      return new Response('{}', { status: 402, headers: { 'payment-required': encodePaymentRequiredHeader(required) } });
    }
    counts.sent++;
    const mode = w.send ?? 'ok';
    if (mode === 'timeout' || (mode === 'timeout-then-ok' && counts.sent === 1)) throw new Error('The operation timed out');
    if (mode === 'reject') return new Response('{"error":"nope"}', { status: 402 });
    return new Response('{"answer":42}', { headers: { 'payment-response': encodePaymentResponseHeader({ success: true, transaction: HASH, network: CAIP2 }) } });
  }) as typeof fetch;
  const deps: PayDeps = {
    payer: PAYER, ledger, fetch: fetchFake,
    caps: { perPayment: ccdToMicro(w.caps?.per ?? '1'), daily: ccdToMicro(w.caps?.day ?? '5') },
    sign: async () => { counts.signed++; return { header: `signature-${counts.signed}`, nonce: 7n, expiresAt: clock / 1000 + 300 }; },
    check: async () => next(w.reports ?? [report()], counts.checks++),
    chain: {
      finalizedHeight: async () => 100n,
      nextNonce: async () => (w.chain === 'nonce-used' ? 8n : 7n),
      findTransfer: async () => ((w.chain ?? 'paid') === 'paid' && counts.sent > 0 ? { hash: HASH, ok: true, fee: '5650925', feePaidBy: OTHER } : null),
    },
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  };
  const read = (name: string) => { try { return readFileSync(join(ledger.dir, name), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  return { deps, counts, log: () => read('decisions.jsonl'), alerts: () => read('alerts.jsonl') };
}

const buy: Purchase = { requestId: 'req-000001', agentId: '9', url: 'https://seller.test/x' };

test('check -> decision -> payment -> receipt', async () => {
  const w = world();
  const r = await pay(buy, w.deps);
  assert.equal(r.outcome, 'delivered');
  assert.equal(r.txHash, HASH);
  assert.deepEqual(w.log().map((e) => e.event), ['check', 'decision', 'check', 'payment', 'receipt', 'payment']);
});

test('retry does not charge twice', async () => {
  const w = world();
  await pay(buy, w.deps);
  const again = await pay(buy, w.deps);
  assert.equal(again.outcome, 'replayed');
  assert.deepEqual(again.response, { answer: 42 });
  assert.deepEqual([w.counts.signed, w.counts.sent], [1, 1]);
});

test('paid but no reply: reports it happened; the retry reuses the same signature', async () => {
  const w = world({ send: 'timeout-then-ok' });
  const first = await pay(buy, w.deps);
  assert.equal(first.outcome, 'paid-not-delivered');
  assert.equal(first.txHash, HASH);
  const second = await pay(buy, w.deps);
  assert.equal(second.outcome, 'delivered');
  assert.equal(w.counts.signed, 1);
});

test('settlement timeout with nothing on chain: not paid once the signature has expired', async () => {
  const r = await pay(buy, world({ send: 'timeout', chain: 'never' }).deps);
  assert.equal(r.outcome, 'not-paid');
});

test('cannot tell whether it happened: unknown, alert, and never a second signature', async () => {
  const w = world({ send: 'timeout', chain: 'nonce-used' });
  assert.equal((await pay(buy, w.deps)).outcome, 'unknown');
  assert.equal((await pay(buy, w.deps)).outcome, 'unknown');
  assert.equal(w.counts.signed, 1);
  assert.ok(w.alerts().length >= 1);
});

for (const [name, world_, pattern] of [
  ['seller revoked between check and payment', { reports: [report(), report('fail')] }, /re-check refused: Lavra verdict is fail/],
  ['card changed between check and payment', { reports: [report('pass', 'aa'), report('pass', 'bb')] }, /card changed/],
  ['checker unreachable at the re-check', { reports: [report(), report('unknown')] }, /verdict is unknown/],
  ['payTo changed between check and payment', { payTos: [SELLER, OTHER] }, /payTo changed/],
] as [string, World, RegExp][]) {
  test(`${name} -> refused, nothing sent`, async () => {
    const w = world(world_);
    const r = await pay(buy, w.deps);
    assert.equal(r.outcome, 'refused');
    assert.match(r.reason, pattern);
    assert.equal(w.counts.sent, 0);
    assert.equal(w.deps.ledger.spentToday(), 0n);
  });
}

for (const verdict of ['fail', 'unknown'] as const) {
  test(`verdict ${verdict} -> refused before anything is signed`, async () => {
    const w = world({ reports: [report(verdict)] });
    assert.equal((await pay(buy, w.deps)).outcome, 'refused');
    assert.equal(w.counts.signed, 0);
  });
}

test('pass-with-warnings is paid, and the warning is in the decision log', async () => {
  const w = world({ reports: [report('pass-with-warnings')] });
  assert.equal((await pay(buy, w.deps)).outcome, 'delivered');
  assert.match(w.log().find((e) => e.event === 'decision').reason, /warnings: active warning/);
});

test('per-payment cap -> refused and alerted', async () => {
  const w = world({ amount: '2000000' });
  const r = await pay(buy, w.deps);
  assert.match(r.alert!, /per-payment cap/);
  assert.equal(w.counts.signed, 0);
  assert.equal(w.alerts().length, 1);
});

test('daily cap -> the third 1 CCD payment is refused and alerted', async () => {
  const w = world({ caps: { per: '1', day: '2' } });
  assert.equal((await pay({ ...buy, requestId: 'day-000001' }, w.deps)).outcome, 'delivered');
  assert.equal((await pay({ ...buy, requestId: 'day-000002' }, w.deps)).outcome, 'delivered');
  const third = await pay({ ...buy, requestId: 'day-000003' }, w.deps);
  assert.match(third.alert!, /daily cap/);
  assert.equal(w.counts.sent, 2);
});

test('two purchases at once: only one proceeds', async () => {
  const w = world();
  const results = await Promise.allSettled([pay(buy, w.deps), pay(buy, w.deps)]);
  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(w.counts.sent, 1);
});

test('no answer from Lavra is unknown, never pass', async () => {
  const down = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
  assert.equal((await lavraClient('http://127.0.0.1:1', down)('1')).verdict, 'unknown');
});

test('a rate-limited checker is asked again after the wait; if it stays limited the answer is unknown', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  let calls = 0;
  const once429 = (async () => (++calls === 1
    ? new Response('', { status: 429, headers: { 'retry-after': '60' } })
    : new Response(JSON.stringify(report())))) as typeof fetch;
  assert.equal((await lavraClient('http://x.test', once429, undefined, sleep)('1')).verdict, 'pass');
  assert.deepEqual(waits, [60_000]);
  const always = (async () => new Response('', { status: 429 })) as typeof fetch;
  assert.equal((await lavraClient('http://x.test', always, undefined, sleep)('1')).verdict, 'unknown');
});

const redirected = () => report('pass-with-warnings', 'aa', [{ id: 'payment_destination', result: 'warning', reason: `possible payment redirection: payTo ${SELLER} is not the agent's registered wallet ${OTHER}`, evidence: null }]);

test('payTo is not the registered wallet and not pinned -> refused as possible redirection, alerted, nothing signed', async () => {
  const w = world({ reports: [redirected()] });
  const r = await pay(buy, w.deps);
  assert.equal(r.outcome, 'refused');
  assert.match(r.reason, /possible payment redirection.*not an owner-approved payout address/);
  assert.equal(w.counts.signed, 0);
  assert.equal(w.alerts().length, 1);
});

test('payTo is not the registered wallet but is the pinned payout address -> paid, logged as approved by owner', async () => {
  const w = world({ reports: [redirected()] });
  const r = await pay({ ...buy, payouts: [SELLER] }, w.deps);
  assert.equal(r.outcome, 'delivered');
  assert.match(w.log().find((e) => e.event === 'decision').reason, /known payout address, approved by owner/);
});

test('a pinned address does not excuse a different payTo', async () => {
  const w = world({ reports: [redirected()] });
  assert.equal((await pay({ ...buy, payouts: [OTHER] }, w.deps)).outcome, 'refused');
});
