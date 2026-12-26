import { create } from 'zustand';
import type { Auction, AuctionSummary, Bid, BidReceipt, UnifiedHnsAuction, UserBidData, AuctionPhase, OpenedName } from '../types/auction';
import type { Domain, NameState } from '../types/domain';
import { computeAuctionPhase } from '../lib/name-utils';
import { NETWORKS } from '../lib/constants';
import type { NetworkName } from '../lib/constants';
import { getAuctionSchedule, getBlocksUntilNextPhase } from '../lib/auction-timing';
import { useConnectionStore } from './connection-store';

interface AuctionsStore {
  // Legacy fields (kept for backward compat)
  auctions: Auction[];
  bids: Bid[];
  summary: AuctionSummary;
  isLoading: boolean;
  error: string | null;
  justRevealed: string[];
  pendingReveals: string[];

  // Unified fields
  unifiedAuctions: UnifiedHnsAuction[];
  currentBlock: number;

  // Names the wallet opened for auction, from transaction history
  openedNames: OpenedName[];

  // Local bid receipts (saved at bid time — source of truth for
  // unrevealed True Bid Value, since hsd hides value on-chain)
  bidReceipts: Record<string, BidReceipt>;

  // Opened names the user has dismissed from the Opened tab
  openedHidden: string[];

  // Names the user just redeemed (persisted to cover hsd sync lag)
  justRedeemed: string[];

  // Names the user just registered (persisted to cover hsd sync lag)
  justRegistered: string[];

  fetchAuctions: () => Promise<void>;
  fetchBids: () => Promise<void>;
  getAuctionInfo: (name: string) => Promise<Auction | null>;
  refreshSummary: () => Promise<void>;
  markJustRevealed: (name: string) => void;
  markPendingReveal: (name: string) => void;

  // New unified methods
  fetchUnifiedAuctions: () => Promise<void>;
  loadJustRevealed: () => Promise<void>;
  loadBidReceipts: () => Promise<void>;
  loadJustRedeemed: () => Promise<void>;
  loadJustRegistered: () => Promise<void>;
  markJustRedeemed: (name: string) => void;
  markJustRegistered: (name: string) => void;
  saveBidReceiptLocal: (receipt: BidReceipt) => void;
}

const EMPTY_SUMMARY: AuctionSummary = {
  openingCount: 0,
  activeBidCount: 0,
  pendingRevealCount: 0,
  wonUnregisteredCount: 0,
  pendingRedeemCount: 0,
  totalLockedHNS: 0,
};

export const useAuctionsStore = create<AuctionsStore>((set, get) => ({
  auctions: [],
  bids: [],
  summary: EMPTY_SUMMARY,
  isLoading: false,
  error: null,
  justRevealed: [],
  pendingReveals: [],
  unifiedAuctions: [],
  currentBlock: 0,
  openedNames: [],
  bidReceipts: {},
  openedHidden: [],
  justRedeemed: [],
  justRegistered: [],

  fetchAuctions: async () => {
    set({ isLoading: true, error: null });
    try {
      const rawAuctions = await window.api.wallet.getAuctions();
      set({ auctions: rawAuctions as Auction[], isLoading: false });
    } catch (err) {
      set({ isLoading: false, error: err instanceof Error ? err.message : 'Failed to fetch auctions' });
    }
  },

  fetchBids: async () => {
    try {
      const bids = await window.api.wallet.getBids();
      const bidList = bids as Bid[];
      set({ bids: bidList });
      // A name is only fully revealed once EVERY own bid on it has a
      // matching reveal (per-bid authoritative flag).
      const confirmed = (name: string) => {
        const own = bidList.filter(b => b.name === name && b.own);
        return own.length > 0 && own.every(b => b.revealed);
      };
      const justRevealed = get().justRevealed.filter(name => !confirmed(name));
      const pendingReveals = get().pendingReveals.filter(name => !confirmed(name));
      set({ justRevealed, pendingReveals });
    } catch {
      // Ignore
    }
  },

  getAuctionInfo: async (name) => {
    try {
      const auction = await window.api.wallet.getAuctionInfo(name);
      return auction as Auction | null;
    } catch {
      return null;
    }
  },

  refreshSummary: async () => {
    try {
      const [auctions, bids] = await Promise.all([
        window.api.wallet.getAuctions(),
        window.api.wallet.getBids(),
      ]);
      const auctionList = auctions as Auction[];
      const bidList = (bids as Bid[]).filter(b => b.own);
      const auctionStates = new Map<string, string>();
      const auctionHighest = new Map<string, number>();
      auctionList.forEach(a => {
        auctionStates.set(a.name, a.state);
        auctionHighest.set(a.name, Number(a.highest) || 0);
      });

      // Per-name sets so multiple bids on one name count once, mirroring the
      // Dashboard and lifecycle tabs.
      const wonNames = new Set<string>();
      const redeemNames = new Set<string>();
      const revealNames = new Set<string>();
      const activeNames = new Set<string>();

      const bidsByName = new Map<string, Bid[]>();
      for (const b of bidList) {
        const list = bidsByName.get(b.name);
        if (list) list.push(b);
        else bidsByName.set(b.name, [b]);
      }

      for (const [name, ownBids] of bidsByName) {
        const state = auctionStates.get(name);
        if (state === 'OPENING' || state === 'BIDDING') {
          activeNames.add(name);
          continue;
        }
        if (state === 'REVEAL') {
          if (ownBids.some(b => !b.revealed)) revealNames.add(name);
          continue;
        }
        const highest = auctionHighest.get(name) || 0;
        for (const b of ownBids) {
          if (!b.revealed || b.redeemed) continue;
          const isWinner = highest > 0 && b.value > 0 && b.value >= highest;
          if (isWinner) wonNames.add(name);
          else redeemNames.add(name);
        }
      }

      const summary = {
        openingCount: auctionList.filter(a => a.state === 'OPENING').length,
        activeBidCount: activeNames.size,
        pendingRevealCount: revealNames.size,
        wonUnregisteredCount: wonNames.size,
        pendingRedeemCount: redeemNames.size,
        totalLockedHNS: bidList.reduce((sum, b) => sum + b.lockup, 0),
      };
      set({ summary, auctions: auctionList, bids: bidList });
    } catch {
      // Ignore
    }
  },

  loadJustRevealed: async () => {
    try {
      const names = await window.api.db.getRevealedNames();
      if (!Array.isArray(names) || names.length === 0) return;
      try {
        const bids = await window.api.wallet.getBids() as Bid[];
        // Keep a marker only while the name still has an own bid without a
        // matching reveal (covers the gap between sendReveal and hsd
        // recording the REVEAL record). Stale markers from earlier auctions
        // are pruned so they cannot mask a new unrevealed bid.
        const stillPending = names.filter(name => {
          const own = bids.filter(b => b.name === name && b.own);
          return own.some(b => !b.revealed);
        });
        const confirmed = names.filter(n => !stillPending.includes(n));
        for (const n of confirmed) {
          window.api.db.removeRevealedName(n).catch(() => {});
        }
        set({ justRevealed: stillPending });
      } catch {
        set({ justRevealed: names });
      }
    } catch {
      // DB may not be ready
    }
  },

  loadBidReceipts: async () => {
    try {
      const receipts = await window.api.db.getAllBidReceipts();
      if (receipts && typeof receipts === 'object') {
        set({ bidReceipts: receipts as Record<string, BidReceipt> });
      }
    } catch {
      // DB may not be ready
    }
  },

  saveBidReceiptLocal: (receipt: BidReceipt) => {
    set(prev => ({ bidReceipts: { ...prev.bidReceipts, [receipt.name]: receipt } }));
  },

  markJustRevealed: (name: string) => {
    const justRevealed = get().justRevealed;
    if (!justRevealed.includes(name)) {
      set({ justRevealed: [...justRevealed, name] });
      window.api.db.addRevealedName(name).catch(() => {});
    }
  },

  markPendingReveal: (name: string) => {
    const pendingReveals = get().pendingReveals;
    if (!pendingReveals.includes(name)) {
      set({ pendingReveals: [...pendingReveals, name] });
    }
  },

  loadJustRedeemed: async () => {
    try {
      const names = await window.api.db.getJustRedeemed();
      if (!Array.isArray(names) || names.length === 0) return;
      // The wallet's per-bid reveal/spend state is authoritative. Keep a
      // marker only when the wallet has no own bid for the name anymore
      // (the bid was pruned after redeeming) so the settled Lost row can
      // still be shown. As soon as the wallet knows the bid (including
      // whether its reveal output was spent), drop the marker so it cannot
      // hide a genuinely redeemable losing bid.
      try {
        const bids = await window.api.wallet.getBids() as Bid[];
        const stillPending = names.filter(n => !bids.some(b => b.name === n && b.own));
        const confirmed = names.filter(n => !stillPending.includes(n));
        for (const n of confirmed) {
          window.api.db.removeJustRedeemed(n).catch(() => {});
        }
        set({ justRedeemed: stillPending });
      } catch {
        set({ justRedeemed: names });
      }
    } catch { /* DB may not be ready */ }
  },

  markJustRedeemed: (name: string) => {
    const justRedeemed = get().justRedeemed;
    if (!justRedeemed.includes(name)) {
      set({ justRedeemed: [...justRedeemed, name] });
      window.api.db.addJustRedeemed(name).catch(() => {});
    }
  },

  loadJustRegistered: async () => {
    try {
      const names = await window.api.db.getJustRegistered();
      if (!Array.isArray(names) || names.length === 0) return;
      try {
        const bids = await window.api.wallet.getBids() as Bid[];
        // Once the winning bid's reveal output has been spent (authoritative
        // per-bid `redeemed`), the registration is settled and the marker is
        // no longer needed. Keep markers while no own bid data is available.
        const stillPending = names.filter(n => {
          const own = bids.filter(b => b.name === n && b.own);
          if (own.length === 0) return true;
          return !own.some(b => b.revealed && b.redeemed);
        });
        const confirmed = names.filter(n => !stillPending.includes(n));
        for (const n of confirmed) {
          window.api.db.removeJustRegistered(n).catch(() => {});
        }
        set({ justRegistered: stillPending });
      } catch {
        set({ justRegistered: names });
      }
    } catch { /* DB may not be ready */ }
  },

  markJustRegistered: (name: string) => {
    const justRegistered = get().justRegistered;
    if (!justRegistered.includes(name)) {
      set({ justRegistered: [...justRegistered, name] });
      window.api.db.addJustRegistered(name).catch(() => {});
    }
  },

  // ============================================================
  // Unified Data Fetching
  //
  // Merges data from THREE API sources (per Core Technical Directives):
  //
  // 1. Node Client: GET /name/:name  → blockchain state
  //    (global auction info: state, height, highest, stats)
  //    THIS IS THE AUTHORITATIVE PHASE SIGNAL — hsd's getnameinfo
  //    state field drives tab bucketing. Block-height math is a
  //    fallback for when node detail is unavailable.
  //
  // 2. Wallet Client: GET /wallet/:id/bid/:name → user bid state
  //    (our bids: value, lockup, blind, revealed, redeemed)
  //
  // 3. Local DB (electron-store): bid receipts
  //    (saved at bid time with nonce + bidAmount — source of
  //    truth for unrevealed True Bid Value since hsd hides it
  //    on-chain during the bidding phase)
  //
  // Bob Wallet alignment: app/utils/nameHelpers.js + app/ducks/names.js
  //   - getNameInfo() fetches NODE data
  //   - getYourBids() fetches WALLET bid data
  //   - Merged in the reducer via state.names[name]
  // ============================================================

  fetchUnifiedAuctions: async () => {
    set({ isLoading: true, error: null });
    try {
      // Step 1: Fetch chain height from Node API
      const currentBlock = await window.api.node.getBlockHeight().catch(() => 0);
      const network = (useConnectionStore.getState().network || 'main') as NetworkName;
      const net = NETWORKS[network];

      // Step 2: Fetch wallet bids + bid receipts
      const [bids, walletAuctions, bidReceipts, openedHidden, openedNames] = await Promise.all([
        window.api.wallet.getBids().catch(() => []),
        window.api.wallet.getAuctions().catch(() => []),
        window.api.db.getAllBidReceipts().catch(() => ({})),
        window.api.db.getOpenedHidden().catch(() => []),
        window.api.wallet.getOpenedNames().catch(() => []),
      ]);

      const bidList = bids as Bid[];
      // Own bids grouped per name (a name can have several own bids, e.g. a
      // registered winner plus a still-redeemable losing bid).
      const ownBidsByName = new Map<string, Bid[]>();
      for (const bid of bidList) {
        if (!bid.own) continue;
        const list = ownBidsByName.get(bid.name);
        if (list) list.push(bid);
        else ownBidsByName.set(bid.name, [bid]);
      }
      const walletAuctionMap = new Map<string, Auction>();
      (walletAuctions as Auction[]).forEach(a => walletAuctionMap.set(a.name, a));
      const receiptMap = (bidReceipts as Record<string, BidReceipt>) || {};
      const openedNameList = (openedNames as OpenedName[]) || [];
      const openedHeightByName = new Map(
        openedNameList.map(o => [o.name, o.height] as const),
      );
      // Opens that hsd has not indexed yet have no height/txid. Without this,
      // block math would derive CLOSED for startHeight 0 and the row would
      // briefly render as ended right after the user opened it.
      const pendingOpenedNames = new Set(
        openedNameList
          .filter(o => o.pending || o.height == null)
          .map(o => o.name),
      );

      // Step 2.5: Import names that have bids but aren't tracked by wallet's getAuctions()
      // This ensures the wallet indexes other bidders' bids for these auctions.
      const namesNeedingImport = bidList
        .filter(b => b.own && !walletAuctionMap.has(b.name))
        .map(b => b.name);
      const uniqueNamesNeedingImport = [...new Set(namesNeedingImport)];
      for (const name of uniqueNamesNeedingImport) {
        const walletBid = bidList.find(b => b.name === name && b.own);
        const rescanHeight = walletBid?.height ? Math.max(0, walletBid.height - 100) : undefined;
        try {
          await window.api.wallet.importName(name, rescanHeight);
        } catch (err) {
          console.warn(`[auctions-store] Failed to import name ${name}:`, err);
        }
      }
      // Re-fetch auctions after import to get updated data with other bidders' bids
      if (uniqueNamesNeedingImport.length > 0) {
        const updatedAuctions = await window.api.wallet.getAuctions().catch(() => []);
        (updatedAuctions as Auction[]).forEach(a => walletAuctionMap.set(a.name, a));
      }

      // Step 2.75: Fetch authoritatively owned names for winner fallback.
      // getNames() calls getnames [true] + filters auction states — only names
      // where the wallet has an unspent owner coin are returned. This is the
      // most reliable way to check if the user won (owns the name).
      const ownedNames = new Set((await window.api.wallet.getNames().catch(() => []) as Domain[]).map(d => d.name));

      // Step 3: Build the set of unique names the wallet is involved in.
      //
      // Opened names now come from wallet transaction history (OPEN
      // covenants), not hsd's getAuctions() — that RPC is aliased to
      // getnames() and returns EVERY name the wallet has ever tracked
      // (owned, expired, bid on), which would both flood this list and
      // perform thousands of unnecessary node lookups.
      //
      //   - bidList        → Active/Reveal/Won/Lost
      //   - openedNames    → Opened (and also bid tabs when a bid exists)
      //   - justRedeemed   → keeps settled lost bids visible after pruning
      //   - justRegistered → keeps settled wins visible after hsd sync lag
      const uniqueNames = [
        ...new Set([
          ...bidList.map(b => b.name),
          ...openedNameList.map(o => o.name),
          ...get().justRedeemed,
          ...get().justRegistered,
        ]),
      ];
      const unifiedAuctions: UnifiedHnsAuction[] = [];

      const nodeDetails = await Promise.allSettled(
        uniqueNames.map(async (name) => {
          const detail = await window.api.node.getNameDetail(name);
          return { name, detail };
        }),
      );

      const nodeDetailMap = new Map<string, Record<string, unknown>>();
      for (const result of nodeDetails) {
        if (result.status === 'fulfilled' && result.value.detail) {
          nodeDetailMap.set(result.value.name, result.value.detail as unknown as Record<string, unknown>);
        }
      }

      // Step 4: Merge data into UnifiedHnsAuction for each unique name
      for (const name of uniqueNames) {
        const nodeDetail = nodeDetailMap.get(name);
        const walletAuction = walletAuctionMap.get(name);
        const ownBids = ownBidsByName.get(name) ?? [];
        const receipt = receiptMap[name];

        // Derive openHeight from multiple sources with fallbacks:
        // 1. Node getNameDetail (most authoritative; hsd's height IS openHeight)
        // 2. Wallet auction openHeight
        // 3. History OPEN transaction height (source for the Opened tab)
        // 4. Wallet phase boundary minus the network's actual period lengths
        // A bid height is not a reliable start-height source: bids can be placed
        // anywhere in BIDDING, so it is intentionally not used.
        const startHeight = (nodeDetail?.openHeight as number)
          || walletAuction?.openHeight
          || (openedHeightByName.get(name) ?? 0)
          || (walletAuction?.biddingStartBlock ? walletAuction.biddingStartBlock - net.openPeriod : 0)
          || (walletAuction?.revealStartBlock ? walletAuction.revealStartBlock - net.openPeriod - net.biddingPeriod : 0)
          || (walletAuction?.closeBlock ? walletAuction.closeBlock - net.openPeriod - net.biddingPeriod - net.revealPeriod : 0);
        // Highest bid value source priority:
        //   1. nodeDetail.highest  — hsd's authoritative highest REVEALED bid value
        //      (0 during BIDDING phase since no reveals have happened yet)
        //   2. walletAuction.highest — hsd's wallet-side view; the wallet service
        //      now also includes the max lockup from wallet-tracked bids as a
        //      fallback, which is the strongest visible-on-chain signal during
        //      BIDDING when hsd hides true bid values for Vickrey privacy.
        //   3. Compute from walletAuction.bids lockups directly as a last resort.
        //      Do NOT fall through to walletBid.lockup — using the user's own
        //      lockup as the global highest would make checkIsWinner return true
        //      for any bid where value >= lockup (bids without a blind), incorrectly
        //      marking lost auctions as won.
        const highestBid = (nodeDetail?.highest as number)
          || (walletAuction?.highest as number)
          || (walletAuction?.bids?.length
            ? Math.max(...walletAuction.bids.map(b => b.lockup || 0))
            : 0)
          || 0;
        const rawState = (nodeDetail?.state as string) || walletAuction?.state;

        // Compute blocksUntilNext using the SAME currentBlock (fetched once at line 258)
        // for both node-derived and fallback math — eliminates race condition between
        // getNameDetail's internal getBlockHeight() and our currentBlock.
        let blocksUntilNext: number | null = null;
        const nodeOpenHeight = nodeDetail?.openHeight as number;
        const nodeState = nodeDetail?.state as string;
        const effectiveStartHeight = nodeOpenHeight || startHeight;
        const effectiveState = nodeState || rawState;

        if (effectiveStartHeight > 0 && effectiveState) {
          const schedule = getAuctionSchedule(effectiveStartHeight, network);
          const nodeBlocksUntil = typeof nodeDetail?.blocksUntilNext === 'number'
            ? nodeDetail.blocksUntilNext
            : null;

          if (effectiveState === 'OPENING') {
            blocksUntilNext = nodeBlocksUntil
              ?? Math.max(0, schedule.biddingStart - currentBlock);
          } else if (effectiveState === 'BIDDING') {
            blocksUntilNext = nodeBlocksUntil
              ?? Math.max(0, schedule.biddingEnd - currentBlock);
          } else if (effectiveState === 'REVEAL') {
            blocksUntilNext = nodeBlocksUntil
              ?? Math.max(0, schedule.revealEnd - currentBlock);
          } else if (effectiveState === 'CLOSED' || effectiveState === 'TRANSFER') {
            blocksUntilNext = null;
          } else {
            blocksUntilNext = computeBlocksUntilForPhase(
              computeAuctionPhase(startHeight, currentBlock, undefined, network),
              startHeight,
              currentBlock,
              network,
            );
          }
        } else {
          blocksUntilNext = computeBlocksUntilForPhase(
            computeAuctionPhase(startHeight, currentBlock, undefined, network),
            startHeight,
            currentBlock,
            network,
          );
        }

        // ============================================================
        // Per-bid own state (authoritative).
        //
        // wallet-service links each own bid to its own REVEAL by exact
        // prevout (revealed / reveal value) and checks whether that reveal
        // output has been spent (registered for a winner, redeemed for a
        // loser). Never infer revealed/settled from name-level data: it
        // would mark every own bid on a name as revealed and leave already
        // registered winners looking like unredeemed losers.
        // ============================================================
        const locallyJustRevealed = get().justRevealed.includes(name);
        const locallyJustRedeemed = get().justRedeemed.includes(name);
        const locallyJustRegistered = get().justRegistered.includes(name);
        const closedState = effectiveState === 'CLOSED'
          || effectiveState === 'TRANSFER'
          || effectiveState === 'REVOKED'
          || effectiveState === 'EXPIRED';
        const singleBid = ownBids.length === 1;

        const userBids: UserBidData[] = ownBids.map((bid) => {
          // Local marker only bridges the gap between broadcast and hsd's
          // wallet DB recording the REVEAL record.
          const isRevealed = Boolean(bid.revealed) || locallyJustRevealed;

          // True bid value: authoritative reveal value first (wallet-service
          // fills it from the reveal covenant), then the wallet's own bid
          // record, then the local receipt (keyed by name, so only usable
          // when this name has a single own bid).
          let bidValue = bid.value || 0;
          if (bidValue === 0 && receipt && singleBid) {
            bidValue = receipt.bidAmount * 1_000_000;
          }
          const bidLockup = bid.lockup
            || (receipt && singleBid ? receipt.lockup * 1_000_000 : 0);

          // Winner determination: only meaningful for revealed bids on a
          // closed auction. A winning bid's true value equals hsd's highest
          // revealed bid; a losing bid is strictly lower.
          let isWinner: boolean | null = null;
          if (isRevealed && closedState) {
            if (highestBid > 0 && bidValue > 0) {
              isWinner = bidValue >= highestBid;
            } else if (ownedNames.has(name)) {
              isWinner = true;
            }
          }

          // Settled = the reveal output has been spent (authoritative), or
          // the corresponding local action marker covers the sync gap.
          const settled = Boolean(bid.redeemed)
            || (isWinner === true && locallyJustRegistered)
            || (isWinner === false && locallyJustRedeemed && isRevealed);

          return {
            txid: bid.txHash || '',
            outIndex: bid.outIndex,
            value: bidValue,
            lockup: bidLockup,
            revealed: isRevealed,
            isWinner,
            redeemed: settled,
            blind: bid.blind || (singleBid ? receipt?.nonce : undefined) || undefined,
            bidHeight: bid.height,
            revealTxHash: bid.revealTxHash,
            revealOutIndex: bid.revealOutIndex,
            revealHeight: bid.revealHeight,
          };
        });

        let userBidData: UserBidData | undefined;
        if (userBids.length > 0) {
          // Primary bid: a winning bid if one exists (prefer the still
          // pending one so the Won tab keeps its Register action), otherwise
          // the highest-value bid.
          userBidData = userBids.find(b => b.isWinner === true && !b.redeemed)
            ?? userBids.find(b => b.isWinner === true)
            ?? [...userBids].sort((a, b) => (b.value || 0) - (a.value || 0))[0];
        } else if (locallyJustRedeemed) {
          // Edge case: wallet no longer returns this bid (may have been
          // pruned post-redeem), but we know the user redeemed it.
          // Create a minimal userBidData so the auction stays in the Lost
          // tab as settled rather than falling into the Opened tab.
          const settledLost: UserBidData = {
            txid: '',
            value: 0,
            lockup: 0,
            revealed: true,
            isWinner: false,
            redeemed: true,
          };
          userBids.push(settledLost);
          userBidData = settledLost;
        }

        // ============================================================
        // Phase determination: TRUST hsd's rawState when available.
        //
        // Why: hsd's getnameinfo returns the authoritative state from
        // its own internal state machine. Our block-height math is a
        // rough approximation that can disagree (e.g., the "1-block
        // before reveal" edge case, or if hsd has a different view of
        // when the bidding period ends).
        //
        // The de name at block 332,043 demonstrates this: hsd reports
        // state="Bidding" (auction still in bidding phase), but our
        // block math says REVEAL (332,043 > biddingEnd=331,727).
        // hsd's state is correct per the user's expectation.
        // ============================================================
        const blockChainPhase = computeAuctionPhase(startHeight, currentBlock, userBidData);
        // A pending open has no on-chain height yet, so hsd reports the name
        // as AVAILABLE (the name index only moves when a block is connected).
        // Trusting that raw state would render a just-broadcast open as
        // "Ended" for up to a full block. Force OPENING until history/node
        // data gives us a real open height.
        const isUnconfirmedOpen = startHeight === 0 && pendingOpenedNames.has(name);
        const phase = isUnconfirmedOpen
          ? 'OPENING'
          : rawState
            ? mapRawStateToPhase(rawState as NameState, userBidData)
            : blockChainPhase;

        // Total number of bids on this auction from wallet-tracked data.
        // If walletAuction is missing or carries no bid list (the RPC
        // getauctions alias returns name states only), fall back to the
        // number of own bids.
        const totalBids = walletAuction?.bids?.length || userBids.length || 0;

        // Vickrey price = second-highest revealed bid (what a winner pays on
        // registration). hsd's NameState.value is exactly that once reveals
        // exist; fall back to wallet-tracked non-own revealed bids.
        const nodeSecondHighest = Number(nodeDetail?.value) || 0;
        const otherRevealedBids = (walletAuction?.bids || [])
          .filter(b => !b.own && b.revealed && b.value > 0)
          .sort((a, b) => b.value - a.value);
        const secondHighestBid = nodeSecondHighest > 0
          ? nodeSecondHighest
          : (otherRevealedBids.length > 0 ? otherRevealedBids[0].value : 0);

        const revealPeriodEnded = blockChainPhase === 'REDEEM' || blockChainPhase === 'CLOSED';
        const unified: UnifiedHnsAuction = {
          name,
          currentBlock,
          startHeight,
          blockchainState: phase,
          highestBid,
          secondHighestBid,
          totalBids,
          blocksUntilNext,
          revealPeriodEnded,
          rawState: rawState as NameState,
          userBidData,
          ...(userBids.length > 0 ? { userBids } : {}),
        };

        unifiedAuctions.push(unified);
      }

      // Clean up justRevealed markers once every own bid on the name has a
      // matching reveal (or the name no longer has any own bids). Only the
      // per-bid revealed flag is trusted, not auction-level signals.
      const justRevealedNow = get().justRevealed;
      const revealedStillPending = justRevealedNow.filter((name) => {
        const own = ownBidsByName.get(name) ?? [];
        return own.some(b => !b.revealed);
      });
      const confirmedRevealed = justRevealedNow.filter(n => !revealedStillPending.includes(n));
      if (confirmedRevealed.length > 0) {
        set({ justRevealed: revealedStillPending });
        for (const name of confirmedRevealed) {
          window.api.db.removeRevealedName(name).catch(() => {});
        }
      }

      // Clean up justRedeemed markers once the wallet confirms the spend
      // (all revealed own bids settled). Keep the marker while the wallet
      // still reports a revealed, unspent own bid (sync gap) or has no own
      // bid data at all (pruned history row).
      const justRedeemedNow = get().justRedeemed;
      const redeemedStillPending = justRedeemedNow.filter((name) => {
        const own = ownBidsByName.get(name) ?? [];
        if (own.length === 0) return true;
        return own.some(b => b.revealed && !b.redeemed);
      });
      const confirmedRedeemed = justRedeemedNow.filter(n => !redeemedStillPending.includes(n));
      if (confirmedRedeemed.length > 0) {
        set({ justRedeemed: redeemedStillPending });
        for (const name of confirmedRedeemed) {
          window.api.db.removeJustRedeemed(name).catch(() => {});
        }
      }

      // Clean up justRegistered markers once the wallet confirms the spend
      // that registration performs on the winning bid's reveal output.
      const justRegisteredNow = get().justRegistered;
      const registeredStillPending = justRegisteredNow.filter((name) => {
        const own = ownBidsByName.get(name) ?? [];
        if (own.length === 0) return true;
        return !own.some(b => b.revealed && b.redeemed);
      });
      const confirmedRegistered = justRegisteredNow.filter(n => !registeredStillPending.includes(n));
      if (confirmedRegistered.length > 0) {
        set({ justRegistered: registeredStillPending });
        for (const name of confirmedRegistered) {
          window.api.db.removeJustRegistered(name).catch(() => {});
        }
      }

      set({
        unifiedAuctions,
        currentBlock,
        bidReceipts: receiptMap,
        openedHidden: openedHidden as string[],
        openedNames: openedNameList,
        isLoading: false,
        error: null,
      });
    } catch (err) {
      set({ isLoading: false, error: err instanceof Error ? err.message : 'Failed to fetch unified auctions' });
    }
  },
}));

// ============================================================
// Internal helpers
// ============================================================

/**
 * Map hsd's authoritative NameState to our AuctionPhase.
 *
 *   OPENING/BIDDING/REVEAL → 1:1
 *   CLOSED + (winner|loser) → CLOSED/REDEEM based on user bid data
 *   TRANSFER → CLOSED (name transferred to user)
 *   REVOKED/EXPIRED → CLOSED (settled, no further action)
 */
function mapRawStateToPhase(
  rawState: NameState,
  userBidData?: UserBidData,
): AuctionPhase {
  switch (rawState) {
    case 'OPENING':
    case 'BIDDING':
    case 'REVEAL':
      return rawState;
    case 'CLOSED':
    case 'TRANSFER':
      if (userBidData && !userBidData.redeemed && userBidData.isWinner === false) {
        return 'REDEEM';
      }
      return 'CLOSED';
    case 'REVOKED':
    case 'EXPIRED':
    default:
      return 'CLOSED';
  }
}

/**
 * Compute blocks until the next phase transition for the
 * authoritative (rawState-derived) phase.
 */
function computeBlocksUntilForPhase(
  phase: AuctionPhase,
  startHeight: number,
  currentBlock: number,
  network: NetworkName,
): number | null {
  if (startHeight === 0) return null;
  return getBlocksUntilNextPhase(
    phase,
    getAuctionSchedule(startHeight, network),
    currentBlock,
  );
}


