/** The hard rules. Pure functions, enforced in code rather than asked of a model. */
import { type Caps, microToCcd } from './config.ts';
import type { Report } from './lavra.ts';
import { concerns } from './lavra.ts';

export interface Decision { allow: boolean; reason: string; alert: boolean }

const refuse = (reason: string, alert = false): Decision => ({ allow: false, reason, alert });

export function decide(report: Report, amount: bigint, spentToday: bigint, caps: Caps, sellerMax?: bigint): Decision {
  if (report.verdict !== 'pass' && report.verdict !== 'pass-with-warnings') {
    return refuse(`Lavra verdict is ${report.verdict}: ${concerns(report).join(' | ') || 'no reason given'}`);
  }
  if (amount <= 0n) return refuse('the seller asked for no positive amount');
  if (sellerMax !== undefined && amount > sellerMax) return refuse(`price ${microToCcd(amount)} CCD is above the ${microToCcd(sellerMax)} CCD approved for this seller`, true);
  if (amount > caps.perPayment) return refuse(`per-payment cap hit: ${microToCcd(amount)} CCD asked, cap ${microToCcd(caps.perPayment)} CCD`, true);
  if (spentToday + amount > caps.daily) return refuse(`daily cap hit: ${microToCcd(spentToday)} CCD already committed today, ${microToCcd(amount)} CCD more would pass the ${microToCcd(caps.daily)} CCD cap`, true);
  const warnings = report.verdict === 'pass-with-warnings' ? ` with warnings: ${concerns(report).join(' | ')}` : '';
  return { allow: true, alert: false, reason: `Lavra ${report.verdict}${warnings}; ${microToCcd(amount)} CCD is within caps` };
}

/** What must not move between the first check and the moment of payment. */
export function changedSince(first: Report, again: Report): string | null {
  const a = first.agent, b = again.agent;
  if (!a || !b) return again.agent ? null : 'the agent could not be read again';
  if (a.cardSha256 !== b.cardSha256) return `the agent card changed (${a.cardSha256} -> ${b.cardSha256})`;
  if (a.owner !== b.owner) return `the agent owner changed (${a.owner} -> ${b.owner})`;
  if (a.wallet !== b.wallet) return `the registered wallet changed (${a.wallet} -> ${b.wallet})`;
  return null;
}
