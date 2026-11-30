/** Asks the Lavra checker about a seller. No answer is `unknown`, never `pass`. */
export type Verdict = 'pass' | 'pass-with-warnings' | 'fail' | 'unknown';

export interface Report {
  verdict: Verdict;
  checks: { id: string; result: string; reason: string; evidence: string | null }[];
  checkedAt: string;
  network: string;
  agent?: { tokenId: string; owner: string; wallet: string | null; cardSha256: string | null };
}

export type Check = (agentId: string, payTo?: string, options?: { secondOpinion?: boolean }) => Promise<Report>;

const unknown = (reason: string): Report => ({
  verdict: 'unknown', network: 'testnet', checkedAt: new Date().toISOString(),
  checks: [{ id: 'resolution', result: 'unknown', reason, evidence: null }],
});

/** `token` lets a hosted checker spend on a paid second opinion for this caller. */
export function lavraClient(baseUrl: string, fetchImpl: typeof fetch = fetch, token?: string, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Check {
  return async (agentId, payTo, options = {}) => {
    const url = new URL(`${baseUrl}/check/${encodeURIComponent(agentId)}`);
    url.searchParams.set('fresh', '1'); // money is about to move: never accept a cached answer
    if (payTo) url.searchParams.set('payTo', payTo);
    if (options.secondOpinion) url.searchParams.set('secondOpinion', '1');
    try {
      const ask = () => fetchImpl(url, {
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
        signal: AbortSignal.timeout(options.secondOpinion ? 180_000 : 90_000), // a sleeping free host is slow to wake
      });
      let res = await ask();
      // Checking many candidates can meet a rate limit: wait as told, then ask again. Still no answer is `unknown`.
      for (let tries = 0; res.status === 429 && tries < 2; tries++) {
        await sleep(Math.min(Number(res.headers.get('retry-after')) || 60, 65) * 1000);
        res = await ask();
      }
      if (!res.ok) return unknown(`Lavra answered HTTP ${res.status}`);
      const report = (await res.json()) as Report;
      if (report?.network !== 'testnet' || !Array.isArray(report.checks)) return unknown('Lavra answered something unexpected');
      return report;
    } catch (e) {
      return unknown(`Lavra unreachable: ${(e as Error).message}`);
    }
  };
}

/** The lines worth repeating to a human: everything that did not simply pass. */
export const concerns = (r: Report) => r.checks.filter((c) => c.result !== 'pass').map((c) => `${c.id} ${c.result}: ${c.reason}`);
