/** Wires the live pieces from the environment. The private key is read here and nowhere else. */
import { liveChain } from './chain.ts';
import { capsFromEnv, dataDir, lavraUrl } from './config.ts';
import { findReviewers } from './discover.ts';
import { lavraClient } from './lavra.ts';
import { openLedger } from './ledger.ts';
import type { ReviewDeps } from './review.ts';
import { loadSellers } from './sellers.ts';
import { signer } from './sign.ts';

export function liveDeps(env = process.env): ReviewDeps {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value;
  };
  const ledger = openLedger(dataDir(env));
  const payer = need('PAYER_ADDRESS');
  return {
    payer,
    sign: signer(payer, need('PAYER_PRIVATE_KEY')),
    check: lavraClient(lavraUrl(env), fetch, env.LAVRA_TOKEN || undefined),
    chain: liveChain(),
    ledger,
    caps: capsFromEnv(env),
    sellers: loadSellers(),
    find: () => findReviewers(ledger.dir),
  };
}
