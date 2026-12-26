import { describe, expect, it, vi } from 'vitest';
import { NotificationService } from '../notification-service';
import type { Bid } from '../../../src/types/auction';

interface NameInfoFixture {
  status: string;
  /** Highest revealed bid in HNS (as returned by NodeService.getNameInfo) */
  highestBid: number | null;
}

interface HarnessOptions {
  bids: Bid[];
  names?: Record<string, NameInfoFixture>;
  auctions?: Array<Record<string, unknown>>;
  revealed?: string[];
  redeemed?: string[];
  registered?: string[];
}

function makeBid(name: string, value: number, overrides: Partial<Bid> = {}): Bid {
  return {
    name,
    nameHash: `${name}-namehash`,
    value,
    lockup: value * 2,
    blind: '',
    revealed: true,
    redeemed: false,
    txHash: `${name}-bid-tx`,
    outIndex: 0,
    height: 100,
    own: true,
    ...overrides,
  };
}

function makeHarness(options: HarnessOptions) {
  const walletService = {
    getBids: vi.fn(async () => options.bids),
    getNames: vi.fn(async () => []),
    getAuctions: vi.fn(async () => options.auctions ?? []),
  };
  const nodeService = {
    getBlockHeight: vi.fn(async () => 1_000),
    getNameInfo: vi.fn(async (name: string) => {
      const info = options.names?.[name] ?? { status: 'CLOSED', highestBid: null };
      return {
        name,
        status: info.status,
        owner: null,
        expiryBlock: null,
        expiryDate: null,
        highestBid: info.highestBid,
        value: null,
        recordCount: 0,
        auctionInfo: null,
        error: null,
      };
    }),
  };
  const dbService = {
    getRevealedNames: () => options.revealed ?? [],
    getJustRedeemed: () => options.redeemed ?? [],
    getJustRegistered: () => options.registered ?? [],
  };
  const service = new NotificationService(
    nodeService as never,
    walletService as never,
    dbService as never,
  );
  return { service, walletService, nodeService };
}

describe('NotificationService.getPendingActions — per-bid authoritative state', () => {
  it('does not report registered winning bids as pending redeems or registrations', async () => {
    // Winning bid reveal outputs were spent by REGISTER: revealed + redeemed.
    const { service } = makeHarness({
      bids: [
        makeBid('xn--fi8hha', 135_000_000, { redeemed: true }),
        makeBid('xn--fi8hp2h', 135_000_000, { redeemed: true }),
        makeBid('xn--xrp--yga', 201_000_000, { redeemed: true }),
      ],
      names: {
        'xn--fi8hha': { status: 'CLOSED', highestBid: 135 },
        'xn--fi8hp2h': { status: 'CLOSED', highestBid: 135 },
        'xn--xrp--yga': { status: 'CLOSED', highestBid: 201 },
      },
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingRedeems).toBe(0);
    expect(actions.pendingRedeemNames).toEqual([]);
    expect(actions.pendingRegistrations).toBe(0);
    expect(actions.pendingRegisterNames).toEqual([]);
    expect(actions.pendingReveals).toBe(0);
  });

  it('reports a genuine pending losing bid on a multi-bid name without counting the registered winner', async () => {
    // snok: 0.1 HNS losing bid (reveal output unspent) + 22 HNS winning bid
    // (reveal output spent by REGISTER).
    const { service } = makeHarness({
      bids: [
        makeBid('snok', 100_000, { txHash: 'snok-loser-tx', redeemed: false }),
        makeBid('snok', 22_000_000, { txHash: 'snok-winner-tx', redeemed: true }),
      ],
      names: {
        snok: { status: 'CLOSED', highestBid: 22 },
      },
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingRedeems).toBe(1);
    expect(actions.pendingRedeemNames).toEqual(['snok']);
    expect(actions.pendingRegistrations).toBe(0);
    expect(actions.pendingRegisterNames).toEqual([]);
  });

  it('reports a won but unregistered name as pending registration, not pending redeem', async () => {
    const { service } = makeHarness({
      bids: [makeBid('wonname', 135_000_000, { redeemed: false })],
      names: {
        // 2nd-highest bid = 22 HNS; winner still holds the winning reveal coin.
        wonname: { status: 'CLOSED', highestBid: 135 },
      },
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingRegistrations).toBe(1);
    expect(actions.pendingRegisterNames).toEqual(['wonname']);
    expect(actions.pendingRedeems).toBe(0);
  });

  it('reports a revealed losing bid on a closed auction as pending redeem', async () => {
    const { service } = makeHarness({
      bids: [makeBid('lostname', 5_000_000, { redeemed: false })],
      names: {
        lostname: { status: 'CLOSED', highestBid: 50 },
      },
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingRedeems).toBe(1);
    expect(actions.pendingRedeemNames).toEqual(['lostname']);
    expect(actions.pendingRegistrations).toBe(0);
  });

  it('counts a name once for reveal while any own bid is unrevealed', async () => {
    const { service } = makeHarness({
      bids: [
        makeBid('revealname', 5_000_000, { txHash: 'r1', revealed: false, value: 5_000_000 }),
        makeBid('revealname', 7_000_000, { txHash: 'r2', revealed: true }),
        makeBid('revealedname', 9_000_000, { revealed: true }),
      ],
      names: {
        revealname: { status: 'REVEAL', highestBid: null },
        revealedname: { status: 'REVEAL', highestBid: null },
      },
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingReveals).toBe(1);
    expect(actions.pendingRevealNames).toEqual(['revealname']);
  });

  it('ignores unrevealed bids on closed auctions (not redeemable/registerable)', async () => {
    const { service } = makeHarness({
      bids: [makeBid('neverrevealed', 5_000_000, { revealed: false, redeemed: false })],
      names: {
        neverrevealed: { status: 'CLOSED', highestBid: 50 },
      },
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingRedeems).toBe(0);
    expect(actions.pendingRegistrations).toBe(0);
  });

  it('ignores names that are not in a settled auction state', async () => {
    const { service } = makeHarness({
      bids: [
        makeBid('active', 5_000_000, { revealed: false }),
        makeBid('transfer', 5_000_000, { redeemed: false }),
        makeBid('revoked', 5_000_000, { redeemed: false }),
      ],
      names: {
        active: { status: 'BIDDING', highestBid: null },
        transfer: { status: 'TRANSFER', highestBid: 5 },
        revoked: { status: 'REVOKED', highestBid: 5 },
      },
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingReveals).toBe(0);
    expect(actions.pendingRedeems).toBe(0);
    expect(actions.pendingRegistrations).toBe(0);
  });

  it('honours local action markers while hsd/wallet state catches up', async () => {
    const { service } = makeHarness({
      bids: [
        makeBid('justrevealed', 5_000_000, { revealed: false }),
        makeBid('justredeemed', 5_000_000, { redeemed: false }),
        makeBid('justregistered', 135_000_000, { redeemed: false }),
      ],
      names: {
        justrevealed: { status: 'REVEAL', highestBid: null },
        justredeemed: { status: 'CLOSED', highestBid: 50 },
        justregistered: { status: 'CLOSED', highestBid: 135 },
      },
      revealed: ['justrevealed'],
      redeemed: ['justredeemed'],
      registered: ['justregistered'],
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingReveals).toBe(0);
    expect(actions.pendingRedeems).toBe(0);
    expect(actions.pendingRegistrations).toBe(0);
  });

  it('keeps the full count when more than 10 names are pending', async () => {
    const names: string[] = [];
    const bids: Bid[] = [];
    const nameInfos: Record<string, NameInfoFixture> = {};
    for (let i = 0; i < 12; i++) {
      const name = `lost${i}`;
      names.push(name);
      bids.push(makeBid(name, 1_000_000, { redeemed: false }));
      nameInfos[name] = { status: 'CLOSED', highestBid: 10 };
    }
    const { service } = makeHarness({ bids, names: nameInfos });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingRedeems).toBe(12);
    expect(actions.pendingRedeemNames).toHaveLength(10);
  });

  it('counts pending transfer finalizations from wallet auctions', async () => {
    const { service } = makeHarness({
      bids: [],
      auctions: [
        { name: 'a', state: 'CLOSED' },
        { name: 'b', state: 'TRANSFER' },
        { name: 'c', state: 'REVEAL' },
      ],
    });

    const actions = await service.getPendingActions(1_000);

    expect(actions.pendingFinalizations).toBe(1);
  });
});
