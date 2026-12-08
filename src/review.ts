/** When the payment code changes: find reviewers, check all of them, pay the approved one, keep the verdict with the commit. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Candidate } from './discover.ts';
import { concerns } from './lavra.ts';
import { pay, type PayDeps, type Result } from './pay.ts';
import { type Seller, sellerMax } from './sellers.ts';

export interface ReviewDeps extends PayDeps {
  sellers: Seller[];
  find: () => Promise<Candidate[]>;
}

const REPO = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/;

export function latestCommit(repo: string): string {
  const out = execFileSync('git', ['ls-remote', repo, 'HEAD'], { encoding: 'utf8', timeout: 30_000 });
  const sha = out.split(/\s/)[0];
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('could not read the latest commit');
  return sha;
}

export interface Review {
  repo: string;
  commit: string;
  alreadyReviewed: boolean;
  candidates: { agentId: string; name: string; verdict: string; foundBy: string[]; decision: string }[];
  purchase?: Result;
  file?: string;
}

export async function reviewChange(repo: string, commit: string, deps: ReviewDeps, checkout?: string): Promise<Review> {
  if (!REPO.test(repo)) throw new Error('repo must look like https://github.com/owner/name');
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('commit must be a full 40 character hash');
  const dir = join(deps.ledger.dir, 'reviews');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${repo.split('/').slice(-2).join('_')}@${commit}.json`);
  try { return { ...JSON.parse(readFileSync(file, 'utf8')), alreadyReviewed: true }; } catch { /* not yet */ }

  const review: Review = { repo, commit, alreadyReviewed: false, candidates: [] };
  const found = await deps.find();
  deps.ledger.log('discovery', { repo, commit, candidates: found.map((c) => c.agentId) });
  const payable: Seller[] = [];
  for (const c of found) {
    const report = await deps.check(c.agentId);
    const seller = deps.sellers.find((s) => s.agentId === c.agentId && s.purpose === 'code-review');
    const ok = report.verdict === 'pass' || report.verdict === 'pass-with-warnings';
    const decision = !ok ? `refused: ${concerns(report).join(' | ')}` : seller ? 'eligible to be paid' : 'skipped: no owner-approved payment endpoint for this agent';
    review.candidates.push({ agentId: c.agentId, name: c.name, verdict: report.verdict, foundBy: c.foundBy, decision });
    deps.ledger.log('decision', { agentId: c.agentId, name: c.name, verdict: report.verdict, reason: decision, stage: 'reviewer-selection' });
    if (ok && seller) payable.push(seller);
  }

  // Only a reviewer that was discovered, passed the check and is owner-approved gets paid.
  const seller = payable[0];
  if (!seller) return review;
  review.purchase = await pay({
    requestId: `review-${commit}`, agentId: seller.agentId, url: seller.url, method: seller.method,
    body: { repo, ref: commit }, sponsored: seller.sponsored, sellerMax: sellerMax(seller), payouts: seller.payouts, secondOpinion: true,
  }, deps);

  if (review.purchase.outcome === 'delivered' || review.purchase.outcome === 'replayed') {
    writeFileSync(file, JSON.stringify(review, null, 2), { mode: 0o600 });
    review.file = file;
    deps.ledger.log('review', { repo, commit, file, txHash: review.purchase.txHash });
    if (checkout) execFileSync('git', ['-C', checkout, 'notes', '--ref=lavra-review', 'add', '-f', '-F', file, commit]);
  }
  return review;
}
