import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useAuctionsStore } from '../auctions-store';
import { bucketAuctions } from '../../lib/auction-buckets';
import type { Bid } from '../../types/auction';

const OPENED = {
  name: 'xn--gg-6352aa',
  txid: '427faaad4a5ebe8eb2a9c5b9ac866ac72136f076f32afc38b90d0972bbfacb3d',
  height: 352795,
  time: 1792870492,
};

function makeApi(overrides: {
  getNameDetail?: (name: string) => Promise<unknown>;
  getOpenedNames?: () => Promise<unknown>;
  getOpenedHidden?: () => Promise<unknown>;
  getBids?: () => Promise<unknown>;
  getAuctions?: () => Promise<unknown>;
  getNames?: () => Promise<unknown>;
  getRevealedNames?: () => Promise<unknown>;
  getJustRedeemed?: () => Promise<unknown>;
  getJustRegistered?: () => Promise<unknown>;
} = {}) {
  return {
    node: {
      getBlockHeight: vi.fn().mockResolvedValue(352797),
      getNameDetail: vi.fn(
        overrides.getNameDetail ??
          (async () => ({ openHeight: 352795, state: 'OPENING', highest: 0 })),
      ),
    },
    wallet: {
      getBids: vi.fn(overrides.getBids ?? (async () => [])),
      getAuctions: vi.fn(overrides.getAuctions ?? (async () => [])),
      getNames: vi.fn(overrides.getNames ?? (async () => [])),
      getOpenedNames: vi.fn(overrides.getOpenedNames ?? (async () => [OPENED])),
      importName: vi.fn().mockResolvedValue(undefined),
    },
    db: {
      getAllBidReceipts: vi.fn().mockResolvedValue({}),
      getOpenedHidden: vi.fn(overrides.getOpenedHidden ?? (async () => [])),
      getRevealedNames: vi.fn(overrides.getRevealedNames ?? (async () => [])),
      getJustRedeemed: vi.fn(overrides.getJustRedeemed ?? (async () => [])),
      getJustRegistered: vi.fn(overrides.getJustRegistered ?? (async () => [])),
      removeRevealedName: vi.fn().mockResolvedValue(undefined),
      removeJustRedeemed: vi.fn().mockResolvedValue(undefined),
      removeJustRegistered: vi.fn().mockResolvedValue(undefined),
    },
  };
}

function makeBid(name: string, overrides: Partial<Bid> = {}): Bid {
  return {
    name,
    nameHash: `${name}-namehash`,
    value: 0,
    lockup: 0,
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

function makeClosedAuction(name: string, highest: number, _secondHighest: number) {
  return {
    name,
    state: 'CLOSED',
    highest,
    openHeight: 1_000,
    bids: [],
    reveals: [],
    isWinner: null,
  };
}

function resetStore() {
  useAuctionsStore.setState({
    unifiedAuctions: [],
    openedNames: [],
    openedHidden: [],
    justRevealed: [],
    justRedeemed: [],
    justRegistered: [],
    bidReceipts: {},
    isLoading: false,
    error: null,
  });
}

describe('fetchUnifiedAuctions — history-sourced opened names', () => {
  beforeEach(resetStore);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('includes a history-opened name in unifiedAuctions and openedNames', async () => {
    vi.stubGlobal('window', { api: makeApi() });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    expect(state.error).toBeNull();
    expect(state.openedNames).toEqual([OPENED]);

    const auction = state.unifiedAuctions.find(a => a.name === OPENED.name);
    expect(auction).toBeDefined();
    expect(auction?.blockchainState).toBe('OPENING');
    expect(auction?.startHeight).toBe(352795);
    expect(auction?.blocksUntilNext).toBe(35);
  });

  it('falls back to the history OPEN height when the node has no name detail', async () => {
    vi.stubGlobal('window', {
      api: makeApi({
        getNameDetail: async () => {
          throw new Error('name not found');
        },
      }),
    });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    // Regression: this path used `phase` before its declaration and threw,
    // blanking every auctions tab.
    expect(state.error).toBeNull();

    const auction = state.unifiedAuctions.find(a => a.name === OPENED.name);
    expect(auction).toBeDefined();
    expect(auction?.startHeight).toBe(352795);
    expect(auction?.blockchainState).toBe('OPENING');
    expect(auction?.blocksUntilNext).toBe(35);
  });

  it('keeps a pending (unconfirmed) open visible with a null height', async () => {
    vi.stubGlobal('window', {
      api: makeApi({
        getOpenedNames: async () => [
          { name: 'pending-name', txid: '', height: null, time: 1, pending: true },
        ],
        getNameDetail: async () => {
          throw new Error('not indexed yet');
        },
      }),
    });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    expect(state.error).toBeNull();
    expect(state.openedNames[0].pending).toBe(true);

    const auction = state.unifiedAuctions.find(a => a.name === 'pending-name');
    expect(auction).toBeDefined();
    expect(auction?.startHeight).toBe(0);
    expect(auction?.blockchainState).toBe('OPENING');
  });

  it('keeps a pending open in OPENING when the node reports AVAILABLE', async () => {
    // hsd's name index does not move until the OPEN is mined, so a
    // just-broadcast open resolves to AVAILABLE with no height. That raw
    // state must not make the row look like a closed auction.
    vi.stubGlobal('window', {
      api: makeApi({
        getOpenedNames: async () => [
          { name: 'pending-name', txid: '', height: null, time: 1, pending: true },
        ],
        getNameDetail: async () => ({ state: 'AVAILABLE', openHeight: 0 }),
      }),
    });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    expect(state.error).toBeNull();

    const auction = state.unifiedAuctions.find(a => a.name === 'pending-name');
    expect(auction).toBeDefined();
    expect(auction?.blockchainState).toBe('OPENING');
  });

  it('still exposes dismissed names so the Opened tab can filter them', async () => {
    vi.stubGlobal('window', {
      api: makeApi({ getOpenedHidden: async () => [OPENED.name] }),
    });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    expect(state.openedHidden).toEqual([OPENED.name]);
    expect(state.openedNames.map(o => o.name)).toEqual([OPENED.name]);
  });
});

describe('fetchUnifiedAuctions — per-bid authoritative state', () => {
  beforeEach(resetStore);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('marks a registered winning bid as settled and classifies it as a winner', async () => {
    const bid = makeBid('xn--fi8hha', {
      txHash: 'bid-fi8hha',
      outIndex: 1,
      value: 135_000_000,
      lockup: 500_000_000,
      revealed: true,
      redeemed: true,
    });
    vi.stubGlobal('window', {
      api: makeApi({
        getBids: async () => [bid],
        getAuctions: async () => [makeClosedAuction('xn--fi8hha', 135_000_000, 22_990_000)],
        getNameDetail: async () => ({
          openHeight: 1_000,
          state: 'CLOSED',
          highest: 135_000_000,
          value: 22_990_000,
          blocksUntilNext: null,
        }),
        getOpenedNames: async () => [],
      }),
    });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    expect(state.error).toBeNull();
    const auction = state.unifiedAuctions.find(a => a.name === 'xn--fi8hha')!;
    expect(auction.userBids).toHaveLength(1);
    expect(auction.userBids?.[0]).toMatchObject({
      txid: 'bid-fi8hha',
      outIndex: 1,
      value: 135_000_000,
      lockup: 500_000_000,
      revealed: true,
      isWinner: true,
      redeemed: true,
    });
    expect(auction.userBidData).toMatchObject({ isWinner: true, redeemed: true });
    expect(auction.blockchainState).toBe('CLOSED');
    // Second-highest bid (what the winner paid) comes from hsd's NameState.value.
    expect(auction.secondHighestBid).toBe(22_990_000);
    expect(auction.totalBids).toBe(1);

    const buckets = bucketAuctions(state.unifiedAuctions, [], state.justRegistered, []);
    expect(buckets.wonSettled.map(a => a.name)).toEqual(['xn--fi8hha']);
    expect(buckets.wonPending).toEqual([]);
    expect(buckets.lostPending).toEqual([]);
    expect(buckets.lostSettled).toEqual([]);
  });

  it('keeps a registered winner and a pending losing bid on one name as separate per-bid states', async () => {
    const loser = makeBid('snok', {
      txHash: 'snok-loser',
      value: 100_000,
      lockup: 100_100_000,
      revealed: true,
      redeemed: false,
    });
    const winner = makeBid('snok', {
      txHash: 'snok-winner',
      value: 22_000_000,
      lockup: 50_000_000,
      revealed: true,
      redeemed: true,
    });
    vi.stubGlobal('window', {
      api: makeApi({
        getBids: async () => [loser, winner],
        getAuctions: async () => [makeClosedAuction('snok', 22_000_000, 11_100_000)],
        getNameDetail: async () => ({
          openHeight: 1_000,
          state: 'CLOSED',
          highest: 22_000_000,
          value: 11_100_000,
          blocksUntilNext: null,
        }),
        getOpenedNames: async () => [],
      }),
    });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    const auction = state.unifiedAuctions.find(a => a.name === 'snok')!;
    expect(auction.userBids).toHaveLength(2);
    expect(auction.userBids?.[0]).toMatchObject({
      txid: 'snok-loser',
      value: 100_000,
      isWinner: false,
      revealed: true,
      redeemed: false,
    });
    expect(auction.userBids?.[1]).toMatchObject({
      txid: 'snok-winner',
      value: 22_000_000,
      isWinner: true,
      revealed: true,
      redeemed: true,
    });
    // Legacy single field points at the winning bid.
    expect(auction.userBidData).toMatchObject({
      txid: 'snok-winner',
      value: 22_000_000,
      isWinner: true,
      redeemed: true,
    });

    const buckets = bucketAuctions(state.unifiedAuctions, [], state.justRegistered, []);
    expect(buckets.wonSettled.map(a => a.name)).toEqual(['snok']);
    expect(buckets.wonPending).toEqual([]);
    expect(buckets.lostPending.map(a => a.name)).toEqual(['snok']);
    expect(buckets.lostSettled).toEqual([]);
  });

  it('classifies a won-but-unregistered bid as a pending registration', async () => {
    const bid = makeBid('wonname', {
      value: 135_000_000,
      lockup: 500_000_000,
      revealed: true,
      redeemed: false,
    });
    vi.stubGlobal('window', {
      api: makeApi({
        getBids: async () => [bid],
        getAuctions: async () => [makeClosedAuction('wonname', 135_000_000, 22_990_000)],
        getNameDetail: async () => ({
          openHeight: 1_000,
          state: 'CLOSED',
          highest: 135_000_000,
          value: 22_990_000,
          blocksUntilNext: null,
        }),
        getOpenedNames: async () => [],
      }),
    });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    const auction = state.unifiedAuctions.find(a => a.name === 'wonname')!;
    expect(auction.userBids?.[0]).toMatchObject({
      isWinner: true,
      revealed: true,
      redeemed: false,
    });
    const buckets = bucketAuctions(state.unifiedAuctions, [], state.justRegistered, []);
    expect(buckets.wonPending.map(a => a.name)).toEqual(['wonname']);
    expect(buckets.wonSettled).toEqual([]);
    expect(buckets.lostPending).toEqual([]);
  });

  it('classifies a revealed losing bid on a closed auction as REDEEM / Lost pending', async () => {
    const bid = makeBid('lostname', {
      value: 5_000_000,
      lockup: 10_000_000,
      revealed: true,
      redeemed: false,
    });
    vi.stubGlobal('window', {
      api: makeApi({
        getBids: async () => [bid],
        getAuctions: async () => [makeClosedAuction('lostname', 50_000_000, 20_000_000)],
        getNameDetail: async () => ({
          openHeight: 1_000,
          state: 'CLOSED',
          highest: 50_000_000,
          value: 20_000_000,
          blocksUntilNext: null,
        }),
        getOpenedNames: async () => [],
      }),
    });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    const auction = state.unifiedAuctions.find(a => a.name === 'lostname')!;
    expect(auction.userBids?.[0]).toMatchObject({
      isWinner: false,
      revealed: true,
      redeemed: false,
    });
    expect(auction.blockchainState).toBe('REDEEM');
    const buckets = bucketAuctions(state.unifiedAuctions, [], state.justRegistered, []);
    expect(buckets.lostPending.map(a => a.name)).toEqual(['lostname']);
    expect(buckets.wonPending).toEqual([]);
    expect(buckets.wonSettled).toEqual([]);
  });

  it('applies the local justRevealed marker only while the wallet has not recorded the reveal yet', async () => {
    const bid = makeBid('revealing', {
      value: 5_000_000,
      lockup: 10_000_000,
      revealed: false,
      redeemed: false,
    });
    vi.stubGlobal('window', {
      api: makeApi({
        getBids: async () => [bid],
        getAuctions: async () => [{
          name: 'revealing',
          state: 'REVEAL',
          highest: 0,
          openHeight: 1_000,
          bids: [],
          reveals: [],
          isWinner: null,
        }],
        getNameDetail: async () => ({
          openHeight: 1_000,
          state: 'REVEAL',
          highest: 0,
          value: 0,
          blocksUntilNext: 10,
        }),
        getOpenedNames: async () => [],
      }),
    });
    useAuctionsStore.setState({ justRevealed: ['revealing'] });

    await useAuctionsStore.getState().fetchUnifiedAuctions();

    const state = useAuctionsStore.getState();
    const auction = state.unifiedAuctions.find(a => a.name === 'revealing')!;
    expect(auction.userBids?.[0].revealed).toBe(true);
    expect(auction.blockchainState).toBe('REVEAL');
    // Marker stays while the wallet's authoritative flag is still false.
    expect(state.justRevealed).toEqual(['revealing']);
  });

  it('drops stale justRedeemed markers once the wallet reports per-bid state', async () => {
    const api = makeApi({
      getBids: async () => [
        makeBid('registeredwinner', { revealed: true, redeemed: true }),
        makeBid('snok', { txHash: 'snok-loser', revealed: true, redeemed: false }),
        makeBid('snok', { txHash: 'snok-winner', revealed: true, redeemed: true }),
      ],
      getJustRedeemed: async () => ['registeredwinner', 'snok', 'pruned'],
    });
    vi.stubGlobal('window', { api });

    await useAuctionsStore.getState().loadJustRedeemed();

    const state = useAuctionsStore.getState();
    expect(state.justRedeemed).toEqual(['pruned']);
    expect(api.db.removeJustRedeemed).toHaveBeenCalledWith('registeredwinner');
    expect(api.db.removeJustRedeemed).toHaveBeenCalledWith('snok');
    expect(api.db.removeJustRedeemed).not.toHaveBeenCalledWith('pruned');
  });

  it('drops justRegistered markers once the winning bid reveal output is spent', async () => {
    const api = makeApi({
      getBids: async () => [
        makeBid('xn--fi8hha', { revealed: true, redeemed: true }),
        makeBid('snok', { txHash: 'snok-winner', revealed: true, redeemed: true }),
        makeBid('pending', { revealed: true, redeemed: false }),
      ],
      getJustRegistered: async () => ['xn--fi8hha', 'snok', 'pending', 'pruned'],
    });
    vi.stubGlobal('window', { api });

    await useAuctionsStore.getState().loadJustRegistered();

    const state = useAuctionsStore.getState();
    expect(state.justRegistered).toEqual(['pending', 'pruned']);
    expect(api.db.removeJustRegistered).toHaveBeenCalledWith('xn--fi8hha');
    expect(api.db.removeJustRegistered).toHaveBeenCalledWith('snok');
    expect(api.db.removeJustRegistered).not.toHaveBeenCalledWith('pending');
  });

  it('drops justRevealed markers when every own bid on the name is revealed or the name is gone', async () => {
    const api = makeApi({
      getBids: async () => [
        makeBid('confirmed', { revealed: true }),
        makeBid('pending', { revealed: false }),
        makeBid('pending2', { txHash: 'p2-a', revealed: true }),
        makeBid('pending2', { txHash: 'p2-b', revealed: false }),
      ],
      getRevealedNames: async () => ['confirmed', 'pending', 'pending2', 'stale'],
    });
    vi.stubGlobal('window', { api });

    await useAuctionsStore.getState().loadJustRevealed();

    const state = useAuctionsStore.getState();
    expect(state.justRevealed).toEqual(['pending', 'pending2']);
    expect(api.db.removeRevealedName).toHaveBeenCalledWith('confirmed');
    expect(api.db.removeRevealedName).toHaveBeenCalledWith('stale');
    expect(api.db.removeRevealedName).not.toHaveBeenCalledWith('pending');
  });
});
