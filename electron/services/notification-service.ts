import { EventEmitter } from 'events';
import { Notification } from 'electron';
import type { NodeService } from './node-service';
import type { WalletService } from './wallet-service';
import type { DBService } from './db-service';

const EXPIRY_CRITICAL_BLOCKS = 720;
const EXPIRY_WARNING_BLOCKS = 1440;
const EXPIRY_NOTICE_BLOCKS = 4320;

/**
 * Payload emitted to the renderer on every notification.
 * The renderer uses this to drive the bell dropdown and desktop pop-ups.
 */
export interface NotificationPayload {
  kind: 'reveal' | 'redeem' | 'register' | 'finalize' | 'expire-critical' | 'expire-warning' | 'general';
  title: string;
  body: string;
  count: number;
  /** Optional list of names this notification refers to. */
  names?: string[];
}

/**
 * Result of getPendingActions — returned to the renderer for the
 * dashboard pending-actions widget.
 */
export interface PendingActionsResult {
  pendingReveals: number;
  pendingRedeems: number;
  pendingRegistrations: number;
  pendingFinalizations: number;
  /** Sample of names in each bucket, capped at 10 for the UI. */
  pendingRevealNames: string[];
  pendingRedeemNames: string[];
  pendingRegisterNames: string[];
}

const MAX_NAMES_IN_PAYLOAD = 10;

export class NotificationService extends EventEmitter {
  private nodeService: NodeService;
  private walletService: WalletService;
  private dbService: DBService;
  private pollInterval: NodeJS.Timeout | null = null;
  private lastBlockHeight = 0;
  private notifiedExpiryBlocks = new Set<string>();
  /** Last count we sent to the renderer per kind, so we only re-notify on change. */
  private lastNotifiedCounts: Partial<Record<NotificationPayload['kind'], number>> = {};

  constructor(nodeService: NodeService, walletService: WalletService, dbService: DBService) {
    super();
    this.nodeService = nodeService;
    this.walletService = walletService;
    this.dbService = dbService;
  }

  start(): void {
    if (this.pollInterval) return;
    this.pollInterval = setInterval(() => this.checkAll(), 60000);
  }

  stop(): void {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  private async checkAll(): Promise<void> {
    try {
      const height = await this.nodeService.getBlockHeight();
      if (height !== this.lastBlockHeight) {
        this.lastBlockHeight = height;
        this.emit('newBlock', height);
        await this.checkExpiryAlerts(height);
        await this.checkAuctionAlerts(height);
      }
    } catch {
      // retry next poll
    }
  }

  async getExpiringNames(height: number): Promise<{ critical: Array<{ name: string; blocksLeft: number }>; warning: Array<{ name: string; blocksLeft: number }>; notice: Array<{ name: string; blocksLeft: number }> }> {
    const critical: Array<{ name: string; blocksLeft: number }> = [];
    const warning: Array<{ name: string; blocksLeft: number }> = [];
    const notice: Array<{ name: string; blocksLeft: number }> = [];

    try {
      const names = await this.walletService.getNames();
      for (const n of names) {
        const expiryBlock = n.renewalBlock ? n.renewalBlock + 105120 : null;
        if (!expiryBlock) continue;
        const remaining = expiryBlock - height;
        if (remaining <= 0) continue;
        if (remaining <= EXPIRY_CRITICAL_BLOCKS) critical.push({ name: n.name, blocksLeft: remaining });
        else if (remaining <= EXPIRY_WARNING_BLOCKS) warning.push({ name: n.name, blocksLeft: remaining });
        else if (remaining <= EXPIRY_NOTICE_BLOCKS) notice.push({ name: n.name, blocksLeft: remaining });
      }
    } catch {
      // wallet may not be ready
    }

    return { critical, warning, notice };
  }

  /**
   * Compute all pending actions that require user attention.
   *
   * Per-bid, authoritative state (see WalletService.getBids):
   *   bid.revealed  — a matching own REVEAL exists for this bid's prevout
   *   bid.value     — the revealed (true) bid value
   *   bid.redeemed  — the reveal output has been spent (registered if the
   *                   bid won, redeemed if it lost)
   *
   * Pending actions per name (counted once per name):
   *   REVEAL   — auction in REVEAL phase with an unrevealed own bid
   *   REDEEM   — CLOSED auction with a revealed, unspent losing bid
   *   REGISTER — CLOSED auction with a revealed, unspent winning bid
   *   FINALIZE — wallet has an auction in CLOSING/CLOSED with a pending transfer
   *
   * A winning bid's reveal output is spent by the REGISTER transaction, so
   * once the user registers, `bid.redeemed` becomes true and the bid is no
   * longer pending. Losing bids on the same name keep their own unspent
   * reveal output and are reported independently.
   */
  async getPendingActions(_height: number): Promise<PendingActionsResult> {
    let pendingReveals = 0;
    let pendingRedeems = 0;
    let pendingRegistrations = 0;
    let pendingFinalizations = 0;
    const pendingRevealNames: string[] = [];
    const pendingRedeemNames: string[] = [];
    const pendingRegisterNames: string[] = [];

    // Locally-persisted action markers cover the gap between a successful
    // user action (tx broadcast) and hsd's wallet DB reflecting it.
    const locallyRevealed = new Set<string>();
    const locallyRedeemed = new Set<string>();
    const locallyRegistered = new Set<string>();
    try {
      const revealed = this.dbService.getRevealedNames();
      if (Array.isArray(revealed)) revealed.forEach(n => locallyRevealed.add(n));
      const redeemed = this.dbService.getJustRedeemed();
      if (Array.isArray(redeemed)) redeemed.forEach(n => locallyRedeemed.add(n));
      const registered = this.dbService.getJustRegistered();
      if (Array.isArray(registered)) registered.forEach(n => locallyRegistered.add(n));
    } catch { /* DB not ready */ }

    try {
      const bids = (await this.walletService.getBids()).filter(b => b.own);

      const bidsByName = new Map<string, typeof bids>();
      for (const bid of bids) {
        if (!bid.name) continue;
        const list = bidsByName.get(bid.name);
        if (list) list.push(bid);
        else bidsByName.set(bid.name, [bid]);
      }
      const names = [...bidsByName.keys()];

      // Cross-reference each name with its on-chain state.
      const nameInfos = await Promise.allSettled(
        names.map((name) => this.nodeService.getNameInfo(name)),
      );
      const infoByName = new Map<string, Awaited<ReturnType<NodeService['getNameInfo']>>>();
      names.forEach((name, i) => {
        const result = nameInfos[i];
        if (result.status === 'fulfilled') infoByName.set(name, result.value);
      });

      for (const [name, nameBids] of bidsByName) {
        const info = infoByName.get(name);
        if (!info) continue;
        const state = info.status as string;

        if (state === 'REVEAL') {
          // Any own bid without a matching reveal still needs revealing
          // (unless the user just broadcast a reveal and hsd hasn't caught up).
          const hasUnrevealed = nameBids.some(b => !b.revealed);
          if (hasUnrevealed && !locallyRevealed.has(name)) {
            pendingReveals++;
            if (pendingRevealNames.length < MAX_NAMES_IN_PAYLOAD) pendingRevealNames.push(name);
          }
          continue;
        }

        if (state !== 'CLOSED') continue;

        const highest = typeof info.highestBid === 'number'
          ? Math.round(info.highestBid * 1_000_000)
          : 0;

        let needsRedeem = false;
        let needsRegister = false;

        for (const bid of nameBids) {
          const isRevealed = Boolean(bid.revealed) || locallyRevealed.has(name);
          if (!isRevealed) continue; // unrevealed bids cannot be redeemed/registered

          // Reveal output spent → gone: a winning bid is already registered /
          // the name moved on, and a losing bid has already been redeemed.
          if (bid.redeemed) continue;

          // The winning bid's reveal output becomes the name owner until the
          // REGISTER transaction spends it. Compare the true bid value with
          // hsd's highest revealed bid (converted to dollarydoos).
          const isWinner = highest > 0 && bid.value > 0 && bid.value >= highest;

          if (isWinner) {
            if (!locallyRegistered.has(name)) needsRegister = true;
          } else {
            if (!locallyRedeemed.has(name)) needsRedeem = true;
          }
        }

        if (needsRegister) {
          pendingRegistrations++;
          if (pendingRegisterNames.length < MAX_NAMES_IN_PAYLOAD) pendingRegisterNames.push(name);
        }
        if (needsRedeem) {
          pendingRedeems++;
          if (pendingRedeemNames.length < MAX_NAMES_IN_PAYLOAD) pendingRedeemNames.push(name);
        }
      }

      // getAuctions is best-effort (may fail when node is catching up);
      // don't let failure here lose the reveal/redeem/register counts.
      try {
        const walletAuctions = await this.walletService.getAuctions();
        for (const a of walletAuctions) {
          const state = a.state as string;
          if (state === 'CLOSING' || state === 'CLOSED') {
            pendingFinalizations++;
          }
        }
      } catch {
        // auctions may not be ready — finalization count stays 0
      }
    } catch {
      // wallet may not be ready
    }

    return {
      pendingReveals,
      pendingRedeems,
      pendingRegistrations,
      pendingFinalizations,
      pendingRevealNames,
      pendingRedeemNames,
      pendingRegisterNames,
    };
  }

  private async checkExpiryAlerts(height: number): Promise<void> {
    try {
      const expiring = await this.getExpiringNames(height);
      // Critical alerts.
      for (const item of expiring.critical) {
        const key = `${item.name}:critical`;
        if (this.notifiedExpiryBlocks.has(key)) continue;
        this.notifiedExpiryBlocks.add(key);
        this.sendNotification({
          kind: 'expire-critical',
          title: `Name Expiry CRITICAL: ${item.name}`,
          body: `${item.name} expires in ${item.blocksLeft} blocks (~${Math.round(item.blocksLeft * 10 / 3600)}h). Renew now to avoid losing the name.`,
          count: 1,
          names: [item.name],
        });
      }
      // Warning alerts.
      for (const item of expiring.warning) {
        const key = `${item.name}:warning`;
        if (this.notifiedExpiryBlocks.has(key)) continue;
        this.notifiedExpiryBlocks.add(key);
        this.sendNotification({
          kind: 'expire-warning',
          title: `Name Expiry Warning: ${item.name}`,
          body: `${item.name} expires in ${item.blocksLeft} blocks (~${Math.round(item.blocksLeft * 10 / 3600)}h). Consider renewing soon.`,
          count: 1,
          names: [item.name],
        });
      }
    } catch {
      // retry next poll
    }
  }

  private async checkAuctionAlerts(height: number): Promise<void> {
    try {
      const actions = await this.getPendingActions(height);

      // REVEAL
      if (actions.pendingReveals > 0) {
        this.maybeSend('reveal', actions.pendingReveals, actions.pendingRevealNames, () => ({
          kind: 'reveal',
          title: '⚠️ Pending Reveals',
          body: `You have ${actions.pendingReveals} name${actions.pendingReveals === 1 ? '' : 's'} to reveal. Reveal before the deadline or lose your bid.`,
        }));
      } else {
        this.clearNotified('reveal');
      }

      // REDEEM
      if (actions.pendingRedeems > 0) {
        this.maybeSend('redeem', actions.pendingRedeems, actions.pendingRedeemNames, () => ({
          kind: 'redeem',
          title: '⚠️ Pending Redeems',
          body: `You have ${actions.pendingRedeems} losing bid${actions.pendingRedeems === 1 ? '' : 's'} to redeem and recover your locked HNS.`,
        }));
      } else {
        this.clearNotified('redeem');
      }

      // REGISTER
      if (actions.pendingRegistrations > 0) {
        this.maybeSend('register', actions.pendingRegistrations, actions.pendingRegisterNames, () => ({
          kind: 'register',
          title: '⚠️ Auctions Won — Claim Your Names',
          body: `You won ${actions.pendingRegistrations} auction${actions.pendingRegistrations === 1 ? '' : 's'}. Claim & register the names to take ownership.`,
        }));
      } else {
        this.clearNotified('register');
      }
    } catch {
      // retry next poll
    }
  }

  /**
   * De-duplication helper.
   *
   * We only re-notify when the count actually changes (e.g. user just
   * revealed one of three pending bids). The desktop pop-up is shown
   * alongside the in-app bell notification every time, so the user
   * gets up-to-date info without spam.
   */
  private maybeSend(
    kind: NotificationPayload['kind'],
    count: number,
    names: string[],
    build: () => Omit<NotificationPayload, 'count' | 'names'>,
  ): void {
    const last = this.lastNotifiedCounts[kind];
    if (last === count) return;
    this.lastNotifiedCounts[kind] = count;
    const base = build();
    this.sendNotification({ ...base, count, names: names.slice(0, MAX_NAMES_IN_PAYLOAD) });
  }

  private clearNotified(kind: NotificationPayload['kind']): void {
    if (this.lastNotifiedCounts[kind] !== undefined) {
      this.lastNotifiedCounts[kind] = undefined;
    }
  }

  private sendNotification(payload: NotificationPayload): void {
    if (Notification.isSupported()) {
      new Notification({
        title: `Handess Wallet — ${payload.title}`,
        body: payload.body,
      }).show();
    }
    this.emit('notification', payload);
  }
}
