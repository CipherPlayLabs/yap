import type { DaoProposal } from '@runerealm/orderbook-client';

export function proposalPhase(proposal: Pick<DaoProposal, 'status' | 'endsAt'>, now = Date.now()) {
  return proposal.status === 'active' && now >= proposal.endsAt ? 'awaiting-finalization' : proposal.status;
}

export function proposalLink(link: string): string | null {
  try {
    const url = new URL(link);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch { return null; }
}
