import { describe, expect, it, vi } from 'vitest';
import { WalletService } from '../wallet-service';
import type { HSDConnectionService } from '../hsd-connection';

const WALLET_ID = 'testwallet';

type Raw = Record<string, unknown>;

function outpoint(hash: string, index: number) {
  return { hash, index };
}

function rawBid(
  name: string,
  hash: string,
  index: number,
  value: number | undefined,
  lockup: number,
  own = true,
): Raw {
  return {
    name,
    nameHash: `${name}-namehash`,
    prevout: outpoint(hash, index),
    value,
    lockup,
    blind: `blind-${hash}`,
    height: 100,
    own,
  };
}

function rawReveal(
  name: string,
  hash: string,
  index: number,
  bidHash: string,
  bidIndex: number,
  value: number,
  own = true,
): Raw {
  return {
    name,
    nameHash: `${name}-namehash`,
    prevout: outpoint(hash, index),
    bidPrevout: outpoint(bidHash, bidIndex),
    value,
    height: 110,
    own,
  };
}

interface HarnessOptions {
  bids?: Raw[];
  reveals?: Raw[];
  coins?: Raw[] | Error;
  httpBids?: Raw[];
  httpReveals?: Raw[];
  rpcError?: boolean;
  txouts?: Record<string, unknown>;
  auctionInfo?: Raw | null;
  sendBidResult?: Raw;
}

function makeHarness(options: HarnessOptions = {}) {
  const walletClient = {
    execute: vi.fn(async (method: string) => {
      if (method === 'getbids') {
        if (options.rpcError) throw new Error('rpc down');
        return options.bids ?? [];
      }
      if (method === 'getreveals') {
        if (options.rpcError) throw new Error('rpc down');
        return options.reveals ?? [];
      }
      if (method === 'getwalletinfo') return { walletid: WALLET_ID };
      if (method === 'sendbid') return options.sendBidResult ?? { hash: 'new-bid-tx' };
      return null;
    }),
    get: vi.fn(async (path: string) => {
      if (path === `/wallet/${WALLET_ID}/coin`) {
        if (options.coins instanceof Error) throw options.coins;
        return options.coins ?? [];
      }
      if (path === `/wallet/${WALLET_ID}/bid`) {
        if (options.rpcError) return options.httpBids ?? [];
        throw new Error(`Unexpected GET ${path}`);
      }
      if (path === `/wallet/${WALLET_ID}/reveal`) {
        if (options.rpcError) return options.httpReveals ?? [];
        throw new Error(`Unexpected GET ${path}`);
      }
      if (path.startsWith(`/wallet/${WALLET_ID}/auction/`)) {
        return options.auctionInfo ?? null;
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
  };

  const nodeClient = {
    execute: vi.fn(async (method: string, params?: unknown[]) => {
      if (method === 'gettxout') {
        const key = `${params?.[0]}:${params?.[1]}`;
        return options.txouts && key in options.txouts ? options.txouts[key] : null;
      }
      return null;
    }),
  };

  const connectionService = {
    getClients: () => ({ walletClient, nodeClient }),
    getConfiguredWalletId: () => WALLET_ID,
    getNetwork: () => 'main',
  } as unknown as HSDConnectionService;

  return { service: new WalletService(connectionService), walletClient, nodeClient };
}

describe('WalletService.getBids — authoritative per-bid state', () => {
  it('links each own bid to its own reveal by exact prevout and marks spent reveals settled', async () => {
    // snok: two own bids on one name, both revealed in one tx. The losing
    // bid's reveal output is unspent (pending redeem); the winning bid's
    // reveal output was spent by REGISTER.
    const { service } = makeHarness({
      bids: [
        rawBid('snok', 'bid-loser', 0, 100_000, 100_100_000),
        rawBid('snok', 'bid-winner', 0, 22_000_000, 50_000_000),
      ],
      reveals: [
        rawReveal('snok', 'reveal-tx', 0, 'bid-loser', 0, 100_000),
        rawReveal('snok', 'reveal-tx', 1, 'bid-winner', 0, 22_000_000),
      ],
      // Only the losing reveal output is still an unspent wallet coin.
      coins: [{ hash: 'reveal-tx', index: 0 }],
    });

    const bids = await service.getBids();

    expect(bids).toHaveLength(2);
    expect(bids[0]).toMatchObject({
      name: 'snok',
      txHash: 'bid-loser',
      outIndex: 0,
      revealed: true,
      value: 100_000,
      lockup: 100_100_000,
      redeemed: false,
      revealTxHash: 'reveal-tx',
      revealOutIndex: 0,
    });
    expect(bids[1]).toMatchObject({
      name: 'snok',
      txHash: 'bid-winner',
      outIndex: 0,
      revealed: true,
      value: 22_000_000,
      lockup: 50_000_000,
      redeemed: true,
      revealTxHash: 'reveal-tx',
      revealOutIndex: 1,
    });
  });

  it('does not treat a reveal for one bid as revealing another own bid on the same name', async () => {
    const { service } = makeHarness({
      bids: [
        rawBid('alpha', 'bid-a', 0, 5_000_000, 10_000_000),
        rawBid('alpha', 'bid-b', 0, 7_000_000, 14_000_000),
      ],
      reveals: [
        rawReveal('alpha', 'reveal-a', 0, 'bid-a', 0, 5_000_000),
      ],
      coins: [{ hash: 'reveal-a', index: 0 }],
    });

    const bids = await service.getBids();

    expect(bids[0].revealed).toBe(true);
    expect(bids[0].redeemed).toBe(false);
    expect(bids[1].revealed).toBe(false);
    expect(bids[1].redeemed).toBe(false);
    // hsd stores the true value alongside the blind for own bids, so an
    // unrevealed bid can still carry its wallet-known value.
    expect(bids[1].value).toBe(7_000_000);
    expect(bids[1].revealTxHash).toBeUndefined();
  });

  it('keeps value at 0 for an unrevealed bid whose value is unknown', async () => {
    const { service } = makeHarness({
      bids: [rawBid('alpha', 'bid-a', 0, undefined, 10_000_000)],
      reveals: [],
      coins: [],
    });

    const [bid] = await service.getBids();

    expect(bid.revealed).toBe(false);
    expect(bid.redeemed).toBe(false);
    expect(bid.value).toBe(0);
  });

  it('ignores non-own bids and non-own reveals', async () => {
    const { service } = makeHarness({
      bids: [
        rawBid('alpha', 'bid-a', 0, 5_000_000, 10_000_000, true),
        rawBid('alpha', 'bid-other', 0, 6_000_000, 12_000_000, false),
      ],
      reveals: [
        rawReveal('alpha', 'reveal-a', 0, 'bid-a', 0, 5_000_000, true),
        rawReveal('alpha', 'reveal-other', 0, 'bid-other', 0, 6_000_000, false),
      ],
      coins: [{ hash: 'reveal-a', index: 0 }],
    });

    const bids = await service.getBids();

    expect(bids.map(b => b.txHash)).toEqual(['bid-a']);
    expect(bids[0].revealed).toBe(true);
  });

  it('requests only own bids and reveals when a name is given', async () => {
    const { service, walletClient } = makeHarness({ bids: [], reveals: [] });

    await service.getBids('snok');

    expect(walletClient.execute).toHaveBeenCalledWith('getbids', ['snok', true]);
    expect(walletClient.execute).toHaveBeenCalledWith('getreveals', ['snok', true]);
  });

  it('falls back to node gettxout when the wallet coin list is unavailable', async () => {
    const { service, nodeClient } = makeHarness({
      bids: [
        rawBid('snok', 'bid-loser', 0, 100_000, 100_100_000),
        rawBid('snok', 'bid-winner', 0, 22_000_000, 50_000_000),
      ],
      reveals: [
        rawReveal('snok', 'reveal-tx', 0, 'bid-loser', 0, 100_000),
        rawReveal('snok', 'reveal-tx', 1, 'bid-winner', 0, 22_000_000),
      ],
      coins: new Error('coin endpoint down'),
      // `gettxout` returns the UTXO only while it is unspent.
      txouts: { 'reveal-tx:0': { value: 0.1 } },
    });

    const bids = await service.getBids();

    expect(nodeClient.execute).toHaveBeenCalledWith('gettxout', ['reveal-tx', 0]);
    expect(nodeClient.execute).toHaveBeenCalledWith('gettxout', ['reveal-tx', 1]);
    expect(bids[0].redeemed).toBe(false);
    expect(bids[1].redeemed).toBe(true);
  });

  it('falls back to the wallet HTTP endpoints when the RPC fails', async () => {
    const { service } = makeHarness({
      rpcError: true,
      httpBids: [rawBid('alpha', 'bid-a', 0, 5_000_000, 10_000_000)],
      httpReveals: [rawReveal('alpha', 'reveal-a', 0, 'bid-a', 0, 5_000_000)],
      coins: [],
    });

    const bids = await service.getBids();

    expect(bids).toHaveLength(1);
    expect(bids[0]).toMatchObject({
      name: 'alpha',
      txHash: 'bid-a',
      revealed: true,
      value: 5_000_000,
      redeemed: true,
    });
  });

  it('attaches the receipt nonce from the bid matching the new sendbid tx on multi-bid names', async () => {
    const { service } = makeHarness({
      sendBidResult: { hash: 'new-bid-tx' },
      bids: [
        rawBid('snok', 'old-bid-tx', 0, 100_000, 100_100_000),
        { ...rawBid('snok', 'new-bid-tx', 1, 22_000_000, 50_000_000), blind: 'new-blind' },
      ],
      reveals: [
        rawReveal('snok', 'reveal-tx', 0, 'old-bid-tx', 0, 100_000),
      ],
      coins: [{ hash: 'reveal-tx', index: 0 }],
    });

    const tx = await service.sendBid('snok', 22, 50, '');

    expect(tx._receipt).toMatchObject({
      bidAmount: 22,
      lockup: 50,
      nonce: 'new-blind',
    });
  });
});

describe('WalletService.getAuctionInfo — annotated bids', () => {
  it('marks revealed bids with their reveal value and own spent status', async () => {
    const { service } = makeHarness({
      auctionInfo: {
        name: 'snok',
        nameHash: 'snok-namehash',
        state: 'CLOSED',
        highest: 22_000_000,
        value: 11_100_000,
        owner: outpoint('owner-coin', 0),
        bids: [
          rawBid('snok', 'bid-loser', 0, 100_000, 100_100_000, true),
          rawBid('snok', 'bid-winner', 0, 22_000_000, 50_000_000, true),
          rawBid('snok', 'bid-other', 0, undefined, 40_100_000, false),
        ],
        reveals: [
          rawReveal('snok', 'reveal-tx', 0, 'bid-loser', 0, 100_000, true),
          rawReveal('snok', 'reveal-tx', 1, 'bid-winner', 0, 22_000_000, true),
          rawReveal('snok', 'reveal-other', 0, 'bid-other', 0, 11_100_000, false),
        ],
      },
      coins: [{ hash: 'reveal-tx', index: 0 }],
    });

    const auction = await service.getAuctionInfo('snok');

    expect(auction?.isWinner).toBe(true);
    expect(auction?.bids).toHaveLength(3);
    expect(auction?.bids[0]).toMatchObject({
      txHash: 'bid-loser',
      own: true,
      revealed: true,
      value: 100_000,
      redeemed: false,
    });
    expect(auction?.bids[1]).toMatchObject({
      txHash: 'bid-winner',
      own: true,
      revealed: true,
      value: 22_000_000,
      redeemed: true,
    });
    expect(auction?.bids[2]).toMatchObject({
      txHash: 'bid-other',
      own: false,
      revealed: true,
      value: 11_100_000,
      redeemed: false,
    });
  });

  it('does not report a winner for a losing bid', async () => {
    const { service } = makeHarness({
      auctionInfo: {
        name: 'lostname',
        nameHash: 'lost-namehash',
        state: 'CLOSED',
        highest: 50_000_000,
        value: 20_000_000,
        bids: [rawBid('lostname', 'bid-loser', 0, 5_000_000, 10_000_000, true)],
        reveals: [rawReveal('lostname', 'reveal-tx', 0, 'bid-loser', 0, 5_000_000, true)],
      },
      coins: [{ hash: 'reveal-tx', index: 0 }],
    });

    const auction = await service.getAuctionInfo('lostname');

    expect(auction?.isWinner).toBe(false);
    expect(auction?.bids[0]).toMatchObject({
      revealed: true,
      value: 5_000_000,
      redeemed: false,
    });
  });
});
