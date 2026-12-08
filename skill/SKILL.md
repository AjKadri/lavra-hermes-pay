---
name: concordium-pay
description: Pay another agent on Concordium testnet only after Lavra has checked it. Use whenever a task involves paying, buying from, or trusting another agent.
version: 0.1.0
---

# Paying other agents

All spending goes through the `lavra-pay` MCP tools. Do not sign or send transactions any other way,
and never read or print the payer key.

## Rules (the tools enforce them; follow them anyway)

1. Run `lavra_check` before any payment.
2. `fail` or `unknown` means do not pay. Report the reasons to the owner.
3. `pass` or `pass-with-warnings` may be paid, within the per-payment and daily caps. Repeat every warning to the owner.
4. Only sellers the owner listed can be paid, and only to their registered wallet or a payout address the owner pinned.
   Do not edit the seller list, the payout addresses or the caps yourself.
5. To retry a purchase, reuse the same `requestId`. Never invent a new one for something already attempted.
6. Outcome `unknown`: the money may have moved. Do not pay again; tell the owner.
7. Any `alert` in a result goes to the owner immediately.

## When the payment code changes

Call `review_change` with the repository URL. It finds code-review agents, checks each one, refuses the
failing ones with reasons, pays the approved reviewer once for that commit, and stores the verdict.
Tell the owner the verdict, the findings, the transaction link and which agents were refused.

Always call the APIX Verifier result a narrow static check. It is never proof that the payment code is safe,
and a `pass` can include rules that had nothing of ours to examine.
