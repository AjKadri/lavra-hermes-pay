/** What the chain says. A seller's reply is a claim; this is the evidence. */
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { AccountAddress } from '@concordium/web-sdk';
import { GRPC } from './config.ts';

export interface Transfer { hash: string; ok: boolean; fee: string; feePaidBy: string }

export interface Chain {
  nextNonce(account: string): Promise<bigint>;
  finalizedHeight(): Promise<bigint>;
  /** The first finalized transaction since `fromHeight` in which `from` paid `to` exactly `amount`. */
  findTransfer(q: { from: string; to: string; amount: string; fromHeight: bigint }): Promise<Transfer | null>;
}

export function liveChain(): Chain {
  const client = new ConcordiumGRPCNodeClient(GRPC.host, GRPC.port, credentials.createSsl());
  const finalizedHeight = async () => BigInt((await client.getConsensusStatus()).lastFinalizedBlockHeight as any);
  const scanned = new Map<string, bigint>(); // do not re-read blocks already searched
  return {
    nextNonce: async (account) => BigInt((await client.getNextAccountNonce(AccountAddress.fromBase58(account))).nonce.value),
    finalizedHeight,
    async findTransfer({ from, to, amount, fromHeight }) {
      const key = `${from}|${to}|${amount}|${fromHeight}`;
      const last = await finalizedHeight();
      for (let height = scanned.get(key) ?? fromHeight; height <= last; height++) {
        for (const block of await client.getBlocksAtHeight(height)) {
          for await (const event of client.getBlockTransactionEvents(block)) {
            const s = event as any;
            if (s.type !== 'accountTransaction' || String(s.sender) !== from) continue;
            if (s.transactionType !== 'transfer' || String(s.transfer?.to) !== to) continue;
            if (String(s.transfer.amount?.microCcdAmount ?? s.transfer.amount) !== amount) continue;
            const sponsored = s.sponsor !== undefined && s.sponsor !== null;
            return {
              hash: String(s.hash), ok: true,
              fee: String((sponsored ? s.sponsor.cost : s.cost)?.microCcdAmount ?? (sponsored ? s.sponsor.cost : s.cost)),
              feePaidBy: sponsored ? String(s.sponsor.sponsor) : from,
            };
          }
        }
        scanned.set(key, height + 1n);
      }
      return null;
    },
  };
}
