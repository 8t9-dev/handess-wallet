import type { UnifiedHnsAuction, UserBidData } from '../types/auction';

/**
 * Per-bid state helpers for unified auctions.
 *
 * A single name can have several own bids (for example a winning bid that
 * was registered AND a losing bid whose reveal output is still unspent).
 * Winner/redeem state is therefore tracked per bid, not per name:
 *
 *   isWinner  — only meaningful once the auction is CLOSED and the bid was
 *               revealed (value >= highest revealed bid)
 *   redeemed  — the bid's reveal output has been spent: the REGISTER tx
 *               consumed it for a winning bid, REDEEM consumed it for a
 *               losing bid. `false` means the bid is still actionable
 *               (pending registration when winning, pending redemption
 *               when losing).
 */

export type BidSide = 'won' | 'lost';

/** All own bids for an auction (falls back to the legacy single bid field). */
export function getUserBids(
  auction: Pick<UnifiedHnsAuction, 'userBids' | 'userBidData'>,
): UserBidData[] {
  if (auction.userBids && auction.userBids.length > 0) return auction.userBids;
  return auction.userBidData ? [auction.userBidData] : [];
}

/** Whether a winning bid is settled (registered). */
export function isWinningBidSettled(
  bid: UserBidData,
  justRegistered: readonly string[] = [],
  name?: string,
): boolean {
  if (bid.isWinner !== true) return false;
  return bid.redeemed === true || (name != null && justRegistered.includes(name));
}

/** Whether a losing bid is settled (redeemed). */
export function isLosingBidSettled(bid: UserBidData): boolean {
  return bid.isWinner === false && bid.redeemed === true;
}

export function getWinningBids(
  auction: Pick<UnifiedHnsAuction, 'userBids' | 'userBidData'>,
): UserBidData[] {
  return getUserBids(auction).filter(b => b.isWinner === true);
}

export function getLosingBids(
  auction: Pick<UnifiedHnsAuction, 'userBids' | 'userBidData'>,
): UserBidData[] {
  return getUserBids(auction).filter(b => b.revealed && b.isWinner === false);
}

/** REVEAL phase: at least one own bid has no matching reveal. */
export function hasPendingReveal(
  auction: Pick<UnifiedHnsAuction, 'userBids' | 'userBidData'>,
): boolean {
  const bids = getUserBids(auction);
  return bids.length > 0 && bids.some(b => !b.revealed);
}

/** CLOSED: a revealed winning bid whose reveal output is still unspent. */
export function hasPendingRegistration(
  auction: Pick<UnifiedHnsAuction, 'name' | 'userBids' | 'userBidData'>,
  justRegistered: readonly string[] = [],
): boolean {
  return getWinningBids(auction).some(
    b => !isWinningBidSettled(b, justRegistered, auction.name),
  );
}

/** CLOSED: a revealed losing bid whose reveal output is still unspent. */
export function hasPendingRedeem(
  auction: Pick<UnifiedHnsAuction, 'userBids' | 'userBidData'>,
): boolean {
  return getLosingBids(auction).some(b => !b.redeemed);
}

export function hasSettledRegistration(
  auction: Pick<UnifiedHnsAuction, 'name' | 'userBids' | 'userBidData'>,
  justRegistered: readonly string[] = [],
): boolean {
  const wins = getWinningBids(auction);
  return wins.length > 0 && wins.every(
    b => isWinningBidSettled(b, justRegistered, auction.name),
  );
}

export function hasSettledRedeem(
  auction: Pick<UnifiedHnsAuction, 'userBids' | 'userBidData'>,
): boolean {
  const losses = getLosingBids(auction);
  return losses.length > 0 && losses.every(b => b.redeemed === true);
}

/**
 * Pick the bid a settled-tab row should display.
 * For 'won' the winning bid (preferring one still pending), for 'lost' the
 * losing bid (preferring one still pending).
 */
export function getDisplayBid(
  auction: Pick<UnifiedHnsAuction, 'userBids' | 'userBidData'>,
  variant: BidSide,
): UserBidData | undefined {
  const bids = getUserBids(auction);
  if (variant === 'won') {
    const wins = bids.filter(b => b.isWinner === true);
    return wins.find(b => !b.redeemed) ?? wins[0];
  }
  const losses = bids.filter(b => b.isWinner === false);
  return losses.find(b => !b.redeemed) ?? losses[0];
}

export interface BidSummary {
  /** Sum of true bid values (dollarydoos). */
  value: number;
  /** Highest single bid value (used for "am I highest?" comparisons). */
  maxValue: number;
  /** Sum of lockups (dollarydoos). */
  lockup: number;
  /** True when every own bid has been revealed. */
  allRevealed: boolean;
  /** True when at least one own bid has been revealed. */
  anyRevealed: boolean;
  bidCount: number;
  /** Transaction of the most recent bid. */
  txid: string;
  bidHeight?: number;
}

/** Aggregate own bids for list views that render one row per name. */
export function summarizeBids(
  auction: Pick<UnifiedHnsAuction, 'userBids' | 'userBidData'>,
): BidSummary {
  const bids = getUserBids(auction);
  const latest = [...bids].sort((a, b) => (b.bidHeight ?? 0) - (a.bidHeight ?? 0))[0];
  return {
    value: bids.reduce((sum, b) => sum + (b.value || 0), 0),
    maxValue: bids.reduce((max, b) => Math.max(max, b.value || 0), 0),
    lockup: bids.reduce((sum, b) => sum + (b.lockup || 0), 0),
    allRevealed: bids.length > 0 && bids.every(b => b.revealed),
    anyRevealed: bids.some(b => b.revealed),
    bidCount: bids.length,
    txid: latest?.txid || '',
    bidHeight: latest?.bidHeight,
  };
}
