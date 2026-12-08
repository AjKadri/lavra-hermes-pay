/** The hard rules. Pure functions, enforced in code rather than asked of a model. */
import { type Caps, microToCcd } from './config.ts';
import type { Report } from './lavra.ts';
import { concerns } from './lavra.ts';

export interface Decision { allow: boolean; reason: string; alert: boolean }

const refuse = (reason: string, alert = false): Decision => ({ allow: false, reason, alert });

/**
 * `payTo` differing from the agent's registered wallet: refused (possible payment redirection) unless the owner pinned
 * that exact address as the seller's payout address in sellers.json.
 */
export function decide(report: Report, amount: bigint, spentToday: bigint, caps: Caps, sellerMax?: bigint, payTo?: string, payouts: string[] = []): Decision {
  if (report.verdict !== 'pass' && report.verdict !== 'pass-with-warnings') {
    return refuse(`Lavra verdict is ${report.verdict}: ${concerns(report).join(' | ') || 'no reason given'}`);
  }
  if (amount <= 0n) return refuse('the seller asked for no positive amount');
  const destination = report.checks.find((c) => c.id === 'payment_destination');
  const pinned = Boolean(payTo && payouts.includes(payTo));
  if (destination && destination.result !== 'pass' && !pinned) {
    return refuse(`refused, possible payment redirection: ${destination.reason}; ${payTo ?? 'this address'} is not an owner-approved payout address`, true);
  }
  if (sellerMax !== undefined && amount > sellerMax) return refuse(`price ${microToCcd(amount)} CCD is above the ${microToCcd(sellerMax)} CCD approved for this seller`, true);
  if (amount > caps.perPayment) return refuse(`per-payment cap hit: ${microToCcd(amount)} CCD asked, cap ${microToCcd(caps.perPayment)} CCD`, true);
  if (spentToday + amount > caps.daily) return refuse(`daily cap hit: ${microToCcd(spentToday)} CCD already committed today, ${microToCcd(amount)} CCD more would pass the ${microToCcd(caps.daily)} CCD cap`, true);
  const known = destination && destination.result !== 'pass' ? `; payTo ${payTo} is a known payout address, approved by owner` : '';
  const others = report.checks.filter((c) => c.result !== 'pass' && c.id !== 'payment_destination');
  const warnings = others.length ? ` with warnings: ${others.map((c) => `${c.id} ${c.result}: ${c.reason}`).join(' | ')}` : '';
  return { allow: true, alert: false, reason: `Lavra ${report.verdict}${warnings}${known}; ${microToCcd(amount)} CCD is within caps` };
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
