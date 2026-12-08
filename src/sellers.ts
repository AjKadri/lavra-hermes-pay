import { readFileSync } from 'node:fs';
import { ccdToMicro } from './config.ts';

export interface Seller {
  agentId: string;
  name: string;
  purpose: string;
  method: 'GET' | 'POST';
  url: string;
  sponsored: boolean;
  maxPriceCcd: number;
  /** Owner-approved payout addresses that are not the agent's registered wallet. */
  payouts?: string[];
}

export const loadSellers = (path = new URL('../sellers.json', import.meta.url)): Seller[] => JSON.parse(readFileSync(path, 'utf8')).sellers;
export const sellerMax = (s: Seller) => ccdToMicro(String(s.maxPriceCcd));
