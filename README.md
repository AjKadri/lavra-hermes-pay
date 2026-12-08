# lavra-hermes-pay

How our server-monitoring agent (Hermes) pays other agents over x402 on **Concordium testnet**:

check the seller with Lavra (our trust checker) → decide by fixed rules → sign → check again → pay → confirm on chain → keep the receipt.

Built for the Concordium Trusted Agents Hackathon. Testnet only: there is no network switch.

## The rules, enforced in code

- A Lavra verdict of `fail` or `unknown` is never paid. No answer from Lavra is `unknown`.
- `pass` and `pass-with-warnings` may be paid, under a per-payment cap and a daily cap (UTC). Hitting a cap raises an alert.
- Only sellers listed in `sellers.json` can be paid, at or below the price listed there. The registry does not say where an agent takes payment, so the owner pins it.
- If the seller asks to be paid at an account that is not its registered wallet, the payment is refused (possible redirection), unless the owner pinned that exact address in `payouts`; then it is paid and logged as "known payout address, approved by owner".
- Right before sending, the terms are re-read and the seller re-checked. A changed `payTo`, price, card, owner, wallet or verdict cancels the payment.
- One request id signs once. Retries reuse the same signature, so they cannot charge twice.
- If the seller does not answer, the chain is polled. The result is `paid`, `not paid` or `unknown`; `unknown` is never paid again automatically.
- Every check, decision, payment and receipt is appended to `decisions.jsonl`.

## Use

Needs Node 24+, a running Lavra checker, and a funded testnet account.

```bash
npm install
cp .env.example .env   # fill in the testnet payer
node --env-file=.env src/cli.ts check 1480
node --env-file=.env src/cli.ts review --repo https://github.com/AjKadri/lavra-hermes-pay
node --env-file=.env src/cli.ts log
```

As an MCP server (tools `lavra_check`, `find_reviewers`, `review_change`, `buy`, `decision_log`):

```bash
node --env-file=.env src/mcp.ts
```

`skill/SKILL.md` tells the agent when to use them.

`npm test` runs the failure cases (retry, timeout, changes between check and payment, caps) against a fake seller and chain.

## Limits

- Status: one live payment so far (1 CCD to APIX Verifier); retry, timeout and cap cases are tested against a fake seller and chain.
- The rules bind this code path. An agent with a shell that can read the key could sign by other means: keep the account small and testnet only.
- Self-paid (unsponsored) payments are built here because `@x402/concordium` 2.32 builds only sponsored ones.
- A change made on chain moments ago may not yet be visible to the registry indexer at re-check time.
- The chain lookup matches payer, recipient and amount, so the payer account should be used by this code alone.
