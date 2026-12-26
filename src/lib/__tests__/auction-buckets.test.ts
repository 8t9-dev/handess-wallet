import { describe, it, expect } from 'vitest';
import { bucketAuctions } from '../auction-buckets';
import type { UnifiedHnsAuction, UserBidData } from '../../types/auction';

function auction(
  overrides: Partial<UnifiedHnsAuction> & { name: string },
): UnifiedHnsAuction {
  return {
    currentBlock: 1_000,
    startHeight: 100,
    blockchainState: 'OPENING',
    highestBid: 0,
    totalBids: 0,
    blocksUntilNext: 10,
    ...overrides,
  };
}

function bid(overrides: Partial<UserBidData> = {}): UserBidData {
  return {
    txid: 'bid-tx',
    value: 100,
    lockup: 150,
    revealed: false,
    isWinner: null,
    redeemed: false,
    ...overrides,
  };
}

describe('bucketAuctions — Opened tab', () => {
  it('puts a history-opened name in Opened while OPENING', () => {
    const result = bucketAuctions(
      [auction({ name: 'xn--gg-6352aa' })],
      [],
      [],
      ['xn--gg-6352aa'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['xn--gg-6352aa']);
  });

  it('keeps an opened name in Opened after bidding starts, even without a bid', () => {
    const result = bucketAuctions(
      [auction({ name: 'jacob', blockchainState: 'BIDDING' })],
      [],
      [],
      ['jacob'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['jacob']);
    expect(result.active).toEqual([]);
  });

  it('keeps an opened name in Opened after the auction closes', () => {
    const result = bucketAuctions(
      [auction({ name: 'jacob', blockchainState: 'CLOSED', blocksUntilNext: null })],
      [],
      [],
      ['jacob'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['jacob']);
  });

  it('shows an opened name with a bid in BOTH Opened and Active Bids', () => {
    const result = bucketAuctions(
      [auction({ name: 'jacob', blockchainState: 'BIDDING', userBidData: bid() })],
      [],
      [],
      ['jacob'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['jacob']);
    expect(result.active.map(a => a.name)).toEqual(['jacob']);
  });

  it('does not show non-opened names without a bid in Opened', () => {
    const result = bucketAuctions(
      [auction({ name: 'someone-elses-name', blockchainState: 'OPENING' })],
      [],
      [],
      [],
    );

    expect(result.opened).toEqual([]);
    expect(result.active).toEqual([]);
  });

  it('keeps opened names out of Opened when dismissed, without affecting bid tabs', () => {
    const result = bucketAuctions(
      [auction({ name: 'jacob', blockchainState: 'BIDDING', userBidData: bid() })],
      ['jacob'],
      [],
      ['jacob'],
    );

    expect(result.opened).toEqual([]);
    expect(result.active.map(a => a.name)).toEqual(['jacob']);
  });

  it('hides only the dismissed name when several were opened', () => {
    const result = bucketAuctions(
      [
        auction({ name: 'one', blockchainState: 'BIDDING' }),
        auction({ name: 'two', blockchainState: 'OPENING' }),
      ],
      ['one'],
      [],
      ['one', 'two'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['two']);
  });
});

describe('bucketAuctions — bid-backed tabs remain phase-driven', () => {
  it('buckets won opened names into Opened and Won (pending)', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'won-name',
          blockchainState: 'CLOSED',
          userBidData: bid({ isWinner: true, revealed: true }),
        }),
      ],
      [],
      [],
      ['won-name'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['won-name']);
    expect(result.wonPending.map(a => a.name)).toEqual(['won-name']);
    expect(result.wonSettled).toEqual([]);
  });

  it('buckets a registered opened name into Won (settled)', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'registered',
          blockchainState: 'CLOSED',
          userBidData: bid({ isWinner: true, revealed: true }),
        }),
      ],
      [],
      ['registered'],
      ['registered'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['registered']);
    expect(result.wonSettled.map(a => a.name)).toEqual(['registered']);
    expect(result.wonPending).toEqual([]);
  });

  it('buckets a lost opened name into Lost (pending)', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'lost-name',
          blockchainState: 'CLOSED',
          userBidData: bid({ isWinner: false, revealed: true }),
        }),
      ],
      [],
      [],
      ['lost-name'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['lost-name']);
    expect(result.lostPending.map(a => a.name)).toEqual(['lost-name']);
  });

  it('buckets a redeemed lost name into Lost (settled) while keeping it opened', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'redeemed',
          blockchainState: 'CLOSED',
          userBidData: bid({ isWinner: false, revealed: true, redeemed: true }),
        }),
      ],
      [],
      [],
      ['redeemed'],
    );

    expect(result.opened.map(a => a.name)).toEqual(['redeemed']);
    expect(result.lostSettled.map(a => a.name)).toEqual(['redeemed']);
    expect(result.lostPending).toEqual([]);
  });

  it('puts revealed bids in Reveal Phase', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'revealing',
          blockchainState: 'REVEAL',
          userBidData: bid({ revealed: true }),
        }),
      ],
      [],
      [],
      ['revealing'],
    );

    expect(result.reveal.map(a => a.name)).toEqual(['revealing']);
    expect(result.opened.map(a => a.name)).toEqual(['revealing']);
  });

  it('buckets a registered winning bid (spent reveal output) into Won (settled) even without a justRegistered marker', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'registered-winner',
          blockchainState: 'CLOSED',
          userBidData: bid({ isWinner: true, revealed: true, redeemed: true }),
        }),
      ],
      [],
      [],
      [],
    );

    expect(result.wonSettled.map(a => a.name)).toEqual(['registered-winner']);
    expect(result.wonPending).toEqual([]);
    expect(result.lostPending).toEqual([]);
    expect(result.lostSettled).toEqual([]);
  });

  it('keeps a won-but-unregistered bid in Won (pending)', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'unregistered-winner',
          blockchainState: 'CLOSED',
          userBidData: bid({ isWinner: true, revealed: true, redeemed: false }),
        }),
      ],
      [],
      [],
      [],
    );

    expect(result.wonPending.map(a => a.name)).toEqual(['unregistered-winner']);
    expect(result.wonSettled).toEqual([]);
    expect(result.lostPending).toEqual([]);
  });

  it('buckets a multi-bid name into Won (settled) and Lost (pending) independently', () => {
    // snok: winning 22 HNS bid was registered (reveal output spent); losing
    // 0.1 HNS bid still has an unspent reveal output.
    const result = bucketAuctions(
      [
        auction({
          name: 'snok',
          blockchainState: 'REDEEM',
          userBids: [
            bid({ txid: 'loser', value: 100_000, isWinner: false, revealed: true, redeemed: false }),
            bid({ txid: 'winner', value: 22_000_000, isWinner: true, revealed: true, redeemed: true }),
          ],
          // Legacy primary field points at the winning bid.
          userBidData: bid({ txid: 'winner', value: 22_000_000, isWinner: true, revealed: true, redeemed: true }),
        }),
      ],
      [],
      [],
      [],
    );

    expect(result.wonSettled.map(a => a.name)).toEqual(['snok']);
    expect(result.wonPending).toEqual([]);
    expect(result.lostPending.map(a => a.name)).toEqual(['snok']);
    expect(result.lostSettled).toEqual([]);
  });

  it('buckets a multi-bid name with every bid settled into both settled tabs', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'snok',
          blockchainState: 'CLOSED',
          userBids: [
            bid({ txid: 'loser', isWinner: false, revealed: true, redeemed: true }),
            bid({ txid: 'winner', isWinner: true, revealed: true, redeemed: true }),
          ],
        }),
      ],
      [],
      [],
      [],
    );

    expect(result.wonSettled.map(a => a.name)).toEqual(['snok']);
    expect(result.lostSettled.map(a => a.name)).toEqual(['snok']);
    expect(result.wonPending).toEqual([]);
    expect(result.lostPending).toEqual([]);
  });

  it('keeps an unredeemed losing bid on a name won by the wallet out of Won (pending) when the winning bid is settled', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'mixed',
          blockchainState: 'CLOSED',
          userBids: [
            bid({ txid: 'loser', isWinner: false, revealed: true, redeemed: false }),
            bid({ txid: 'winner', isWinner: true, revealed: true, redeemed: true }),
          ],
        }),
      ],
      [],
      [],
      [],
    );

    expect(result.wonSettled.map(a => a.name)).toEqual(['mixed']);
    expect(result.lostPending.map(a => a.name)).toEqual(['mixed']);
  });

  it('does not bucket a revealed bid with unknown winner status into won or lost tabs', () => {
    const result = bucketAuctions(
      [
        auction({
          name: 'unknown',
          blockchainState: 'CLOSED',
          userBidData: bid({ isWinner: null, revealed: true, redeemed: false }),
        }),
      ],
      [],
      [],
      [],
    );

    expect(result.wonPending).toEqual([]);
    expect(result.wonSettled).toEqual([]);
    expect(result.lostPending).toEqual([]);
    expect(result.lostSettled).toEqual([]);
  });
});
