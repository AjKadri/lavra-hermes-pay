/**
 * check -> decision -> sign -> check again -> send -> prove on chain -> receipt.
 *
 * The same `requestId` never signs twice while an earlier signature could still move money.
 */
import { decodePaymentResponseHeader } from '@x402/core/http';
import { type Caps, microToCcd, txLink } from './config.ts';
import type { Chain, Transfer } from './chain.ts';
import { type Check, type Report, concerns } from './lavra.ts';
import type { Ledger, Payment } from './ledger.ts';
import { changedSince, decide } from './policy.ts';
import { readTerms, type Sign, type Terms } from './sign.ts';

export interface Purchase {
  requestId: string;
  agentId: string;
  url: string;
  method?: 'GET' | 'POST';
  body?: object;
  sponsored?: boolean;
  sellerMax?: bigint;
  /** Payout addresses the owner approved for this seller although they are not its registered wallet. */
  payouts?: string[];
  secondOpinion?: boolean;
}

export interface PayDeps {
  payer: string;
  sign: Sign;
  check: Check;
  chain: Chain;
  ledger: Ledger;
  caps: Caps;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number; // epoch ms
  sendTimeoutMs?: number;
  pollMs?: number;
  /** Called between the first check and the re-check. Used to demonstrate changes in that window. */
  beforeSettle?: () => Promise<void>;
}

export type Outcome =
  | 'delivered'            // paid and the answer arrived
  | 'replayed'             // already paid earlier; nothing sent
  | 'paid-not-delivered'   // money moved, no usable answer
  | 'not-paid'             // the money did not and cannot move
  | 'unknown'              // could not find out; do not pay again
  | 'refused';             // policy said no; nothing sent

export interface Result {
  outcome: Outcome;
  reason: string;
  requestId: string;
  agentId: string;
  report?: Report;
  txHash?: string;
  explorer?: string;
  amountCcd?: string;
  response?: unknown;
  alert?: string;
}

export async function pay(purchase: Purchase, deps: PayDeps): Promise<Result> {
  return deps.ledger.locked(() => run(purchase, deps));
}

async function run(p: Purchase, deps: PayDeps): Promise<Result> {
  const { ledger } = deps;
  const method = p.method ?? 'GET';
  const body = p.body ? JSON.stringify(p.body) : null;
  const base = { requestId: p.requestId, agentId: p.agentId };

  const earlier = ledger.get(p.requestId);
  if (earlier && earlier.state !== 'failed' && earlier.state !== 'signed') {
    if (earlier.url !== p.url || earlier.body !== body) return finish(deps, { ...base, outcome: 'refused', reason: 'this request id was already used for something else' });
    return resume(earlier, deps);
  }

  const request = { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ?? undefined };
  const http = deps.fetch ?? fetch;
  const quote = async (): Promise<Terms> => {
    const res = await http(p.url, { ...request, signal: AbortSignal.timeout(30_000) });
    if (res.status !== 402) throw new Error(`expected HTTP 402 with payment terms, got ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return readTerms(res, p.sponsored ?? true);
  };

  let terms: Terms;
  try { terms = await quote(); } catch (e) {
    return finish(deps, { ...base, outcome: 'refused', reason: `no payable terms: ${(e as Error).message}` });
  }
  const amountCcd = microToCcd(terms.amount);

  const first = await deps.check(p.agentId, terms.payTo, { secondOpinion: p.secondOpinion });
  ledger.log('check', { ...base, stage: 'before-signing', verdict: first.verdict, concerns: concerns(first), payTo: terms.payTo, checkedAt: first.checkedAt });
  const decision = decide(first, terms.amount, ledger.spentToday(), deps.caps, p.sellerMax, terms.payTo, p.payouts);
  ledger.log('decision', { ...base, allow: decision.allow, reason: decision.reason, amountCcd });
  if (!decision.allow) {
    if (decision.alert) ledger.alert(decision.reason, base);
    return finish(deps, { ...base, outcome: 'refused', reason: decision.reason, report: first, amountCcd, alert: decision.alert ? decision.reason : undefined });
  }

  const fromHeight = await deps.chain.finalizedHeight();
  const signed = await deps.sign(terms);
  const payment: Payment = {
    ...base, url: p.url, method, body, payTo: terms.payTo, amount: String(terms.amount), state: 'signed',
    signature: signed.header, nonce: String(signed.nonce), expiresAt: signed.expiresAt, fromHeight: String(fromHeight),
    txHash: null, delivered: false, createdAt: new Date((deps.now ?? Date.now)()).toISOString(),
  };
  ledger.put(payment);

  // Check again right before the signature leaves this machine.
  await deps.beforeSettle?.();
  const abort = (reason: string, report?: Report) => {
    ledger.put({ ...payment, state: 'failed', signature: '' }); // never sent, and now discarded
    ledger.log('decision', { ...base, allow: false, stage: 'before-settling', reason });
    return finish(deps, { ...base, outcome: 'refused', reason, report, amountCcd });
  };
  let again: Terms;
  try { again = await quote(); } catch (e) { return abort(`payment terms could not be confirmed: ${(e as Error).message}`); }
  if (again.payTo !== terms.payTo) return abort(`payTo changed between check and payment (${terms.payTo} -> ${again.payTo})`);
  if (again.amount !== terms.amount) return abort(`price changed between check and payment (${amountCcd} -> ${microToCcd(again.amount)} CCD)`);
  const second = await deps.check(p.agentId, again.payTo, { secondOpinion: p.secondOpinion });
  ledger.log('check', { ...base, stage: 'before-settling', verdict: second.verdict, concerns: concerns(second), checkedAt: second.checkedAt });
  const stillAllowed = decide(second, terms.amount, ledger.spentToday(), deps.caps, p.sellerMax, again.payTo, p.payouts);
  if (!stillAllowed.allow) return abort(`re-check refused: ${stillAllowed.reason}`, second);
  const changed = changedSince(first, second);
  if (changed) return abort(`re-check refused: ${changed}`, second);

  return send({ ...payment, state: 'sent' }, deps, second);
}

/** An earlier attempt may have moved money. Find out; never sign again from here. */
async function resume(payment: Payment, deps: PayDeps): Promise<Result> {
  const { ledger } = deps;
  const base = { requestId: payment.requestId, agentId: payment.agentId };
  const money = { amountCcd: microToCcd(BigInt(payment.amount)), txHash: payment.txHash ?? undefined, explorer: payment.txHash ? txLink(payment.txHash) : undefined };
  // Paid, but the answer never arrived: ask again with the very same signature, which cannot pay twice.
  if (payment.state === 'settled' && !payment.delivered) return send(payment, deps);
  if (payment.state === 'settled') {
    return finish(deps, { ...base, ...money, outcome: 'replayed', reason: 'already paid and delivered; nothing was sent again', response: ledger.readReceipt(payment.requestId)?.response });
  }
  ledger.log('payment', { ...base, note: 'resuming an earlier attempt', state: payment.state });
  const found = await look(payment, deps);
  if (found) return settled(payment, found, deps, null, null);
  const gone = await expired(payment, deps);
  if (gone) {
    ledger.put({ ...payment, state: 'failed' });
    return finish(deps, { ...base, ...money, outcome: 'not-paid', reason: 'the earlier signature expired unused; it is safe to start again' });
  }
  // Still alive: sending the very same signature cannot charge twice.
  return send(payment, deps);
}

async function send(payment: Payment, deps: PayDeps, report?: Report): Promise<Result> {
  const { ledger } = deps;
  ledger.put(payment);
  ledger.log('payment', { requestId: payment.requestId, agentId: payment.agentId, state: 'sent', payTo: payment.payTo, amountCcd: microToCcd(BigInt(payment.amount)), nonce: payment.nonce });

  let answer: unknown = null;
  let claim: string | null = null;
  let problem = '';
  try {
    const res = await (deps.fetch ?? fetch)(payment.url, {
      method: payment.method,
      headers: { 'PAYMENT-SIGNATURE': payment.signature, 'Idempotency-Key': payment.requestId, ...(payment.body ? { 'content-type': 'application/json' } : {}) },
      body: payment.body ?? undefined,
      signal: AbortSignal.timeout(deps.sendTimeoutMs ?? 120_000),
    });
    const text = await res.text();
    try { answer = JSON.parse(text); } catch { answer = text; }
    const proof = res.headers.get('payment-response');
    if (proof) claim = decodePaymentResponseHeader(proof).transaction || null;
    if (!res.ok) problem = `seller answered HTTP ${res.status}: ${text.slice(0, 300)}`;
  } catch (e) {
    problem = `no reply from the seller: ${(e as Error).message}`;
  }

  // Whatever the seller said, poll the chain until we see the transfer or it can no longer happen.
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.pollMs ?? 360_000);
  for (;;) {
    const found = await look(payment, deps);
    if (found) return settled(payment, found, deps, problem ? null : answer, problem || null, report, answer, claim);
    if (await expired(payment, deps)) {
      ledger.put({ ...payment, state: 'failed' });
      return finish(deps, { requestId: payment.requestId, agentId: payment.agentId, outcome: 'not-paid', reason: `not paid: the signature expired unused. ${problem}`.trim(), report, response: answer });
    }
    if (now() >= deadline) break;
    await sleep(4000);
  }
  ledger.put({ ...payment, state: 'unknown' });
  const reason = `could not confirm whether the payment happened; do not pay again. ${problem}`.trim();
  ledger.alert(reason, { requestId: payment.requestId });
  return finish(deps, { requestId: payment.requestId, agentId: payment.agentId, outcome: 'unknown', reason, report, response: answer, alert: reason });
}

async function look(payment: Payment, deps: PayDeps): Promise<Transfer | null> {
  try {
    return await deps.chain.findTransfer({ from: deps.payer, to: payment.payTo, amount: payment.amount, fromHeight: BigInt(payment.fromHeight) });
  } catch { return null; }
}

/** True only when the signature can never be used any more and was not used. */
async function expired(payment: Payment, deps: PayDeps): Promise<boolean> {
  if ((deps.now ?? Date.now)() / 1000 < payment.expiresAt + 30) return false;
  try { return (await deps.chain.nextNonce(deps.payer)) <= BigInt(payment.nonce); } catch { return false; }
}

function settled(payment: Payment, found: Transfer, deps: PayDeps, delivered: unknown, problem: string | null, report?: Report, raw: unknown = delivered, claim: string | null = null): Result {
  const { ledger } = deps;
  const ok = delivered !== null && delivered !== undefined;
  ledger.put({ ...payment, state: 'settled', txHash: found.hash, delivered: ok });
  const receipt = {
    requestId: payment.requestId, agentId: payment.agentId, url: payment.url, payTo: payment.payTo,
    amountCcd: microToCcd(BigInt(payment.amount)), txHash: found.hash, explorer: txLink(found.hash),
    feeCcd: microToCcd(BigInt(found.fee)), feePaidBy: found.feePaidBy, sellerClaimedTx: claim, problem,
  };
  ledger.saveReceipt(payment.requestId, { ...receipt, request: payment.body ? JSON.parse(payment.body) : null, response: raw });
  ledger.log('receipt', receipt);
  return finish(deps, {
    requestId: payment.requestId, agentId: payment.agentId, report, response: raw,
    outcome: ok ? 'delivered' : 'paid-not-delivered',
    reason: ok ? 'paid and delivered; confirmed on chain' : `paid on chain, but nothing usable came back. ${problem ?? 'retry with the same request id to ask for the answer without paying again'}`,
    txHash: found.hash, explorer: txLink(found.hash), amountCcd: receipt.amountCcd,
  });
}

function finish(deps: PayDeps, result: Result): Result {
  deps.ledger.log('payment', { requestId: result.requestId, agentId: result.agentId, outcome: result.outcome, reason: result.reason, txHash: result.txHash });
  return result;
}
