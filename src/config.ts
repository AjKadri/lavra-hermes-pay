/** Concordium TESTNET only. There is deliberately no network switch. */
import { homedir } from 'node:os';
import { join } from 'node:path';

export const NETWORK = 'testnet';
export const CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27';
export const GRPC = { host: 'grpc.testnet.concordium.com', port: 20000 };
export const MCP_URL = 'https://agent-registry-mcp.concordium.com/mcp';
export const INDEXER_URL = 'https://agent-registry-indexer.concordium.com';
export const txLink = (hash: string) => `https://ccdexplorer.io/testnet/transaction/${hash}`;

export const MICRO = 1_000_000n;

/** "1.5" CCD -> 1500000n. Rejects anything that is not a plain non-negative amount. */
export function ccdToMicro(text: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(text.trim());
  if (!m) throw new Error(`not a CCD amount: ${text}`);
  return BigInt(m[1]) * MICRO + BigInt((m[2] ?? '').padEnd(6, '0'));
}
export const microToCcd = (v: bigint) => `${v / MICRO}.${String(v % MICRO).padStart(6, '0')}`;

export interface Caps { perPayment: bigint; daily: bigint }
export const capsFromEnv = (env = process.env): Caps => ({
  perPayment: ccdToMicro(env.PAY_CAP_PER_PAYMENT_CCD || '1'),
  daily: ccdToMicro(env.PAY_CAP_DAILY_CCD || '5'),
});
export const dataDir = (env = process.env) => env.PAY_DATA_DIR || join(homedir(), '.lavra-hermes-pay');
export const lavraUrl = (env = process.env) => (env.LAVRA_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
