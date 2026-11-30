/** Decision log, alerts and payment state, as plain files a human can read. */
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * signed     built and signed, never sent
 * sent       handed to the seller; the money may or may not move
 * settled    seen on chain as paid
 * failed     can no longer move money
 * unknown    we could not find out; counts as spent and blocks a second signature
 */
export type PaymentState = 'signed' | 'sent' | 'settled' | 'failed' | 'unknown';

export interface Payment {
  requestId: string;
  agentId: string;
  url: string;
  method: string;
  body: string | null;
  payTo: string;
  amount: string; // microCCD
  state: PaymentState;
  signature: string; // PAYMENT-SIGNATURE header: reusing it cannot pay twice (same account nonce)
  nonce: string;
  expiresAt: number; // epoch seconds
  fromHeight: string;
  txHash: string | null;
  delivered: boolean;
  createdAt: string;
}

export function openLedger(dir: string, now: () => Date = () => new Date()) {
  mkdirSync(join(dir, 'receipts'), { recursive: true, mode: 0o700 });
  const file = join(dir, 'payments.json');
  const read = (): Record<string, Payment> => {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e: any) {
      if (e.code === 'ENOENT') return {};
      throw new Error(`payment state is unreadable, refusing to pay: ${e.message}`);
    }
  };
  const append = (name: string, entry: object) => appendFileSync(join(dir, name), `${JSON.stringify({ at: now().toISOString(), ...entry })}\n`, { mode: 0o600 });

  return {
    dir,
    log: (event: 'check' | 'decision' | 'payment' | 'receipt' | 'discovery' | 'review', entry: object) => append('decisions.jsonl', { event, ...entry }),
    alert(message: string, entry: object = {}) {
      append('alerts.jsonl', { message, ...entry });
      append('decisions.jsonl', { event: 'alert', message, ...entry });
      console.error(`ALERT: ${message}`);
    },
    get: (requestId: string): Payment | undefined => read()[requestId],
    put(payment: Payment) {
      const all = read();
      all[payment.requestId] = payment;
      writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
    /** Everything that has moved or still might, in the current UTC day. */
    spentToday(): bigint {
      const day = now().toISOString().slice(0, 10);
      return Object.values(read()).filter((p) => p.createdAt.startsWith(day) && p.state !== 'failed' && p.state !== 'signed')
        .reduce((sum, p) => sum + BigInt(p.amount), 0n);
    },
    saveReceipt: (requestId: string, data: object) => writeFileSync(join(dir, 'receipts', `${requestId.replace(/[^\w.-]/g, '_')}.json`), JSON.stringify(data, null, 2), { mode: 0o600 }),
    readReceipt(requestId: string): any {
      try { return JSON.parse(readFileSync(join(dir, 'receipts', `${requestId.replace(/[^\w.-]/g, '_')}.json`), 'utf8')); } catch { return null; }
    },
    /** One payment at a time, across processes: nonces and daily totals depend on it. */
    async locked<T>(work: () => Promise<T>): Promise<T> {
      const lock = join(dir, 'lock');
      try { mkdirSync(lock); } catch {
        if (Date.now() - statSync(lock).mtimeMs < 15 * 60_000) throw new Error('another payment is in progress; try again shortly');
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock);
      }
      try { return await work(); } finally { rmSync(lock, { recursive: true, force: true }); }
    },
  };
}
export type Ledger = ReturnType<typeof openLedger>;
