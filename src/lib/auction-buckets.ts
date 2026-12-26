import type { UnifiedHnsAuction } from '../types/auction';
import { getUserBids } from './bid-state';

export interface AuctionBuckets {
  opened: UnifiedHnsAuction[];
  active: UnifiedHnsAuction[];
  reveal: UnifiedHnsAuction[];
  wonPending: UnifiedHnsAuction[];
  wonSettled: UnifiedHnsAuction[];
  lostPending: UnifiedHnsAuction[];
  lostSettled: UnifiedHnsAuction[];
}

/**
 * Bucket unified auctions into the five lifecycle tabs.
 *
 * The Opened tab is history-driven: every name in `openedNames` (OPEN
 * covenants found in wallet transaction history) stays there until the user
 * dismisses it, regardless of the auction's current phase or whether the user
 * placed a bid. A name can therefore appear in Opened AND in one of the
 * bid-backed tabs at the same time.
 *
 * The bid-backed tabs keep their original phase/bid-driven behaviour:
 *   Active Bids  = OPENING/BIDDING with a user bid
 *   Reveal Phase = REVEAL with a user bid
 *   Won          = closed auction with a winning own bid (pending/settled)
 *   Lost         = closed auction with a losing own bid (pending/settled)
 *
 * Settlement is per bid: a winning bid is settled once its reveal output has
 * been spent by REGISTER (or the local justRegistered marker is present); a
 * losing bid is settled once its reveal output has been spent by REDEEM.
 * A single name can have both a registered winning bid and a still-redeemable
 * losing bid, in which case it appears in Won (settled) AND Lost (pending).
 */
export function bucketAuctions(
  auctions: UnifiedHnsAuction[],
  openedHidden: string[],
  justRegistered: string[],
  openedNames: string[] = [],
): AuctionBuckets {
  const opened: UnifiedHnsAuction[] = [];
  const active: UnifiedHnsAuction[] = [];
  const reveal: UnifiedHnsAuction[] = [];
  const wonPending: UnifiedHnsAuction[] = [];
  const wonSettled: UnifiedHnsAuction[] = [];
  const lostPending: UnifiedHnsAuction[] = [];
  const lostSettled: UnifiedHnsAuction[] = [];

  const openedSet = new Set(openedNames);
  const hiddenSet = new Set(openedHidden);
  const registeredSet = new Set(justRegistered);

  for (const a of auctions) {
    const userBids = getUserBids(a);
    const hasUserBid = userBids.length > 0;
    const phase = a.blockchainState;

    // History-sourced Opened list. Intentionally independent of phase and
    // bid status so opened names persist until manually cleared.
    if (openedSet.has(a.name) && !hiddenSet.has(a.name)) {
      opened.push(a);
    }

    // Names with no user bid have no other tab to appear in.
    if (!hasUserBid) continue;

    switch (phase) {
      case 'OPENING':
        // User bid during OPENING phase — waiting for BIDDING to start.
        active.push(a);
        break;
      case 'BIDDING':
        active.push(a);
        break;
      case 'REVEAL':
        // In reveal phase — show regardless of whether this specific bid was
        // already revealed; it leaves once the auction closes.
        reveal.push(a);
        break;
      case 'REDEEM':
      case 'CLOSED': {
        // Per-bid classification. Both phases are handled identically: a
        // name can be in REDEEM because a losing bid is pending while its
        // winning bid is already registered.
        const wins = userBids.filter(b => b.isWinner === true);
        const losses = userBids.filter(b => b.isWinner === false);

        if (wins.length > 0) {
          const pending = wins.some(
            b => !(b.redeemed === true || registeredSet.has(a.name)),
          );
          (pending ? wonPending : wonSettled).push(a);
        }

        if (losses.length > 0) {
          const pending = losses.some(b => b.redeemed !== true);
          (pending ? lostPending : lostSettled).push(a);
        }
        break;
      }
    }
  }

  return { opened, active, reveal, wonPending, wonSettled, lostPending, lostSettled };
}
