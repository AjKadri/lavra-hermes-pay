/** Reads payment terms and signs one payment. Nothing is sent from here. */
import { AccountAddress, buildBasicAccountSigner, CcdAmount, TransactionExpiry } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient, credentials } from '@concordium/web-sdk/nodejs';
import { Transaction } from '@concordium/web-sdk/transactions';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { ExactConcordiumScheme } from '@x402/concordium/exact/client';
import { CAIP2, GRPC } from './config.ts';

export interface Terms { payTo: string; amount: bigint; sponsored: boolean; requirement: any; required: any }

const ACCOUNT = /^[1-9A-HJ-NP-Za-km-z]{50}$/;

/** The native-CCD testnet option from a 402 reply, preferring the kind of fee payment we can use. */
export async function readTerms(response: Response, wantSponsored: boolean): Promise<Terms> {
  const header = response.headers.get('payment-required');
  const required: any = header ? decodePaymentRequiredHeader(header) : await response.json();
  const usable = (required?.accepts ?? []).filter((a: any) => a.scheme === 'exact' && a.network === CAIP2 && a.asset === 'CCD' && ACCOUNT.test(a.payTo) && /^\d{1,18}$/.test(a.amount));
  const requirement = usable.find((a: any) => Boolean(a.extra?.feePayer) === wantSponsored);
  if (!requirement) throw new Error(`the seller offers no ${wantSponsored ? 'sponsored' : 'self-paid'} CCD payment on Concordium testnet`);
  return { payTo: requirement.payTo, amount: BigInt(requirement.amount), sponsored: wantSponsored, requirement, required };
}

export interface Signed { header: string; nonce: bigint; expiresAt: number }
export type Sign = (terms: Terms) => Promise<Signed>;

const plain = (v: any): any => typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : v;

export function signer(address: string, privateKey: string): Sign {
  const account = { accountAddress: AccountAddress.fromBase58(address), signer: buildBasicAccountSigner(privateKey) };
  const node = () => new ConcordiumGRPCNodeClient(GRPC.host, GRPC.port, credentials.createSsl());
  return async (terms) => {
    const { nonce } = await node().getNextAccountNonce(account.accountAddress);
    const lifetime = Math.min(Number(terms.requirement.maxTimeoutSeconds) || 300, 300);
    const expiresAt = Math.floor(Date.now() / 1000) + lifetime - 5;
    if (terms.sponsored) {
      const client = new x402Client().register(CAIP2, new ExactConcordiumScheme(account));
      client.setSpendControls({ allowedAssets: [{ network: CAIP2, asset: 'CCD', maxAmountPerPayment: String(terms.amount) }] });
      const payload = await client.createPaymentPayload({ ...terms.required, accepts: [terms.requirement] });
      return { header: encodePaymentSignatureHeader(payload), nonce: BigInt(nonce.value), expiresAt: expiresAt + 5 };
    }
    // @x402/concordium only builds sponsored payments. Self-paid: the same payload without a sponsor.
    const unsigned = Transaction.transfer({ toAddress: AccountAddress.fromBase58(terms.payTo), amount: CcdAmount.fromMicroCcd(terms.amount) })
      .addMetadata({ sender: account.accountAddress, nonce, expiry: TransactionExpiry.fromEpochSeconds(expiresAt) })
      .build();
    const signed = await Transaction.sign(unsigned, account.signer);
    const header = encodePaymentSignatureHeader({
      x402Version: 2, resource: terms.required.resource, accepted: terms.requirement,
      payload: { signedTransaction: plain(Transaction.toJSON(signed)) },
    } as any);
    return { header, nonce: BigInt(nonce.value), expiresAt };
  };
}
