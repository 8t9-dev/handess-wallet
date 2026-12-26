import { describe, expect, it, vi } from 'vitest';
import { WalletService } from '../wallet-service';
import type { HSDConnectionService } from '../hsd-connection';

const WALLET_ID = 'testagain';
const TX_HASH = 'aa'.repeat(32);
const BLOCK_HASH = 'bb'.repeat(32);
const WALLET_ADDRESS = 'hs1qwalletaddress';
const RECIPIENT_ADDRESS = 'hs1qrecipientaddress';
const SENDER_ADDRESS = 'hs1qsenderaddress';

const ORBIS_HASH = 'c8801349fb10f56186e414c2d30e46e18f09d7a0544eed0fef895e16158d18cf';
const SNOK_HASH = '5fc58d66758b04b33abb3ea74e3a62007338b8e47e7f4ecf2e422193720ff033';
const ALPHA_HASH = '11'.repeat(32);
const BETA_HASH = '22'.repeat(32);

const ORBIS_BID_TX = '6571b79a3e6192da3e198012c46f2a68d3af7dbfeed8a0dbc03112d8eeea8095';
const ORBIS_REVEAL_TX = '83a933b7077e8ce481982f186868134a6bac167219532f8728a187d167b9cf17';
const ORBIS_REGISTER_TX = '9f750c95c07ec54ad6f8828b799c6143c97e59e12ea38e03380c369aaba62171';

interface CovenantFixture {
  type: number;
  action: string;
  items: string[];
}

function covenant(
  type: number,
  action: string,
  nameHash: string,
  rawName?: string,
): CovenantFixture {
  const items = [nameHash, '00000000'];
  if (rawName) items.push(Buffer.from(rawName, 'ascii').toString('hex'));
  return { type, action, items };
}

function historyEntry(
  hash: string,
  height: number,
  fee: number,
  inputs: Array<Record<string, unknown>>,
  outputs: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    hash,
    height,
    block: BLOCK_HASH,
    time: 1_793_094_193,
    fee,
    confirmations: 2,
    inputs,
    outputs,
  };
}

/** Wallet history entry input (has the coin value at the top level). */
function entryInput(value: number): Record<string, unknown> {
  return {
    address: WALLET_ADDRESS,
    value,
    path: { account: 0, change: false, derivation: "m/0'/0/0" },
  };
}

/** Node `/tx/:hash` input: the spent coin, including its covenant. */
function coinInput(value: number, cov?: CovenantFixture): Record<string, unknown> {
  return {
    address: WALLET_ADDRESS,
    coin: {
      version: 0,
      height: 356_301,
      value,
      address: WALLET_ADDRESS,
      ...(cov ? { covenant: cov } : {}),
    },
  };
}

/** Covenant outputs pay the wallet, so they are not counted as sent value. */
function output(value: number, cov?: CovenantFixture): Record<string, unknown> {
  return {
    value,
    address: WALLET_ADDRESS,
    ...(cov ? { covenant: cov } : {}),
  };
}


function makeHarness() {
  const walletClient = {
    execute: vi.fn(async (method: string) => {
      if (method === 'getaddressesbyaccount') return [WALLET_ADDRESS];
      if (method === 'getnames' || method === 'getbids' || method === 'getauctions') return [];
      return null;
    }),
    get: vi.fn(async (path: string) => {
      if (path === `/wallet/${WALLET_ID}/tx/history`) {
        return [
          {
            // The wallet-scoped HTTP endpoint uses `hash`/`height`/`block`,
            // while the legacy JSON-RPC path used `txid`/`blockheight`.
            hash: TX_HASH,
            height: 353_168,
            block: BLOCK_HASH,
            time: 1_793_094_193,
            fee: 10_300,
            confirmations: 1,
            inputs: [{ address: WALLET_ADDRESS, value: 6_884_000 }],
            outputs: [
              { address: RECIPIENT_ADDRESS, value: 6_873_700 },
              { address: WALLET_ADDRESS, value: 10_000 },
            ],
          },
        ];
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
    getAccounts: vi.fn(async () => ['default']),
    getTX: vi.fn(async () => null),
    post: vi.fn(async () => ({ success: true })),
    send: vi.fn(async () => ({ hash: TX_HASH, fee: 10_300 })),
  };

  const nodeClient = {
    getTX: vi.fn(async (_hash: string) => ({
      fee: '0.010300',
      outputs: [
        { address: RECIPIENT_ADDRESS, value: 6_873_700 },
        { address: WALLET_ADDRESS, value: 10_000 },
      ],
      inputs: [
        { address: WALLET_ADDRESS, value: 1_993_000 },
        { address: WALLET_ADDRESS, value: 4_891_000 },
      ],
    })),
    execute: vi.fn(async (_method: string, _params?: unknown[]) => null as string | null),
  };

  const connectionService = {
    getClients: () => ({ walletClient, nodeClient }),
    getConfiguredWalletId: () => WALLET_ID,
  } as unknown as HSDConnectionService;

  return { service: new WalletService(connectionService), walletClient, nodeClient };
}

describe('WalletService.getTxHistory', () => {
  it('uses the active wallet HTTP history and maps its fields', async () => {
    const { service, walletClient } = makeHarness();

    const [tx] = await service.getTxHistory();

    expect(walletClient.get).toHaveBeenCalledWith(
      `/wallet/${WALLET_ID}/tx/history`,
      expect.objectContaining({ account: 'default', limit: 100, reverse: true }),
    );
    // hsd's listhistory RPC throws "Assertion failed" on wallets with
    // unresolved history records, so it must not be used when HTTP works.
    expect(walletClient.execute).not.toHaveBeenCalledWith('listhistory', expect.anything());
    expect(tx).toMatchObject({
      hash: TX_HASH,
      height: 353_168,
      block: BLOCK_HASH,
      time: 1_793_094_193,
      category: 'send',
      amount: -6_873_700,
      fee: 10_300,
      confirmations: 1,
    });
    expect(tx.event).toContain('Sent HNS');
  });

  it('expands a batched FINALIZE into one row per name with a single fee', async () => {
    const { service, walletClient, nodeClient } = makeHarness();
    const names = ['alpha', 'beta', 'gamma'];
    const outputs = [
      ...names.map((name, index) => ({
        address: WALLET_ADDRESS,
        value: 100_000,
        covenant: {
          type: 10,
          action: 'FINALIZE',
          items: [`${index}`.padStart(2, '0').repeat(32), '00000000', Buffer.from(name).toString('hex')],
        },
      })),
      { address: WALLET_ADDRESS, value: 200_000 },
    ];

    walletClient.get.mockResolvedValueOnce([{
      hash: TX_HASH,
      height: 354_000,
      block: BLOCK_HASH,
      time: 1_793_094_193,
      fee: 30_000,
      confirmations: 2,
      inputs: [{ address: WALLET_ADDRESS, value: 500_000, path: { account: 0, index: 0 } }],
      outputs,
    }]);
    nodeClient.getTX.mockResolvedValueOnce({
      fee: '0.030000',
      inputs: [{ address: WALLET_ADDRESS, value: 500_000 }],
      outputs,
    });

    const rows = await service.getTxHistory();

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.name)).toEqual(names);
    expect(rows.map((row) => row.category)).toEqual(['finalize', 'finalize', 'finalize']);
    expect(rows.map((row) => row.event)).toEqual([
      'Finalize transfer of alpha',
      'Finalize transfer of beta',
      'Finalize transfer of gamma',
    ]);
    expect(rows.map((row) => row.fee)).toEqual([30_000, 0, 0]);
    // FINALIZE only spends a fee: the amount column stays at zero so the fee
    // is not counted twice (it is already shown in the fee column).
    expect(rows.map((row) => row.amount)).toEqual([0, 0, 0]);
    expect(new Set(rows.map((row) => row.rowId)).size).toBe(3);
    expect(rows.every((row) => row.hash === TX_HASH)).toBe(true);
  });

  it('does not charge the recipient a fee for an incoming name transfer', async () => {
    const { service, walletClient, nodeClient } = makeHarness();
    const nameHash = 'cc'.repeat(32);
    const outputs = [
      {
        address: WALLET_ADDRESS,
        value: 500_000,
        covenant: { type: 9, action: 'TRANSFER', items: [nameHash, '00000000'] },
      },
      { address: SENDER_ADDRESS, value: 480_000 },
    ];

    walletClient.get.mockResolvedValueOnce([{
      hash: TX_HASH,
      height: 354_001,
      block: BLOCK_HASH,
      time: 1_793_094_500,
      fee: 0,
      confirmations: 1,
      inputs: [{ address: SENDER_ADDRESS, value: 1_000_000 }],
      outputs,
    }]);
    nodeClient.getTX.mockResolvedValueOnce({
      fee: '0.000200',
      inputs: [{ address: SENDER_ADDRESS, value: 1_000_000 }],
      outputs,
    });
    nodeClient.execute.mockImplementation(async (method: string) =>
      method === 'getnamebyhash' ? 'incomingname' : null);

    const rows = await service.getTxHistory();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      hash: TX_HASH,
      category: 'transfer',
      name: 'incomingname',
      amount: 500_000,
      fee: 0,
      event: 'Transfer name incomingname',
    });
  });

  it('shows the blind and excess-bid refunds for an orbis-style auction', async () => {
    const { service, walletClient, nodeClient } = makeHarness();

    const bidOutputs = [
      output(500_000_000, covenant(3, 'BID', ORBIS_HASH, 'orbis')),
      output(5_299_819_450),
    ];
    const revealOutputs = [
      output(300_000_000, covenant(4, 'REVEAL', ORBIS_HASH)),
      output(199_978_900),
    ];
    const registerOutputs = [
      output(100_100_000, covenant(6, 'REGISTER', ORBIS_HASH)),
      output(199_878_700),
    ];

    walletClient.get.mockResolvedValueOnce([
      historyEntry(ORBIS_BID_TX, 356_301, 21_700, [entryInput(5_799_841_150)], bidOutputs),
      historyEntry(ORBIS_REVEAL_TX, 356_303, 21_100, [entryInput(500_000_000)], revealOutputs),
      historyEntry(ORBIS_REGISTER_TX, 356_304, 21_300, [entryInput(300_000_000)], registerOutputs),
    ]);

    const nodeTxs: Record<string, Record<string, unknown>> = {
      [ORBIS_BID_TX]: {
        fee: '0.021700',
        inputs: [coinInput(5_799_841_150)],
        outputs: bidOutputs,
      },
      [ORBIS_REVEAL_TX]: {
        fee: '0.021100',
        inputs: [coinInput(500_000_000, covenant(3, 'BID', ORBIS_HASH, 'orbis'))],
        outputs: revealOutputs,
      },
      [ORBIS_REGISTER_TX]: {
        fee: '0.021300',
        inputs: [coinInput(300_000_000, covenant(4, 'REVEAL', ORBIS_HASH))],
        outputs: registerOutputs,
      },
    };
    nodeClient.getTX.mockImplementation(async (hash: string) => nodeTxs[hash] ?? null);
    nodeClient.execute.mockImplementation(async (method: string, params?: unknown[]) =>
      method === 'getnamebyhash' && params?.[0] === ORBIS_HASH ? 'orbis' : null);

    const rows = await service.getTxHistory();

    expect(rows).toHaveLength(3);
    const byCategory = new Map(rows.map((row) => [row.category, row]));
    // The 500 HNS lockup is the only debit. Reveal returns the 200 HNS blind;
    // register returns the 199.9 HNS excess over the 100.1 HNS name value.
    expect(byCategory.get('bid')).toMatchObject({
      name: 'orbis', amount: -500_000_000, fee: 21_700,
    });
    expect(byCategory.get('reveal')).toMatchObject({
      name: 'orbis', amount: 200_000_000, fee: 21_100,
    });
    expect(byCategory.get('register')).toMatchObject({
      name: 'orbis', amount: 199_900_000, fee: 21_300,
    });
    expect(rows.reduce((sum, row) => sum + row.amount, 0)).toBe(-100_100_000);
    expect(rows.reduce((sum, row) => sum + row.fee, 0)).toBe(64_100);
  });

  it('returns the full blind when one reveal covers two bids for the same name', async () => {
    const { service, walletClient, nodeClient } = makeHarness();
    const revealOutputs = [
      output(100_000, covenant(4, 'REVEAL', SNOK_HASH)),
      output(22_000_000, covenant(4, 'REVEAL', SNOK_HASH)),
      output(127_962_000),
    ];

    walletClient.get.mockResolvedValueOnce([
      historyEntry('44'.repeat(32), 356_303, 38_000, [entryInput(150_100_000)], revealOutputs),
    ]);
    nodeClient.getTX.mockResolvedValueOnce({
      fee: '0.038000',
      inputs: [
        coinInput(100_100_000, covenant(3, 'BID', SNOK_HASH, 'snok')),
        coinInput(50_000_000, covenant(3, 'BID', SNOK_HASH, 'snok')),
      ],
      outputs: revealOutputs,
    });
    nodeClient.execute.mockImplementation(async (method: string, params?: unknown[]) =>
      method === 'getnamebyhash' && params?.[0] === SNOK_HASH ? 'snok' : null);

    const rows = await service.getTxHistory();

    // Both REVEAL outputs belong to the same name and collapse into one row.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'reveal',
      name: 'snok',
      // 100.1 + 50 locked, 22.1 revealed: 128 HNS of blind comes back.
      amount: 128_000_000,
      fee: 38_000,
    });
  });

  it('splits a batched bid transaction into one amount per name', async () => {
    const { service, walletClient, nodeClient } = makeHarness();
    const outputs = [
      output(100_000_000, covenant(3, 'BID', ALPHA_HASH, 'alpha')),
      output(200_000_000, covenant(3, 'BID', BETA_HASH, 'beta')),
      output(699_970_000),
    ];

    walletClient.get.mockResolvedValueOnce([
      historyEntry('55'.repeat(32), 356_310, 30_000, [entryInput(1_000_000_000)], outputs),
    ]);
    nodeClient.getTX.mockResolvedValueOnce({
      fee: '0.030000',
      inputs: [coinInput(1_000_000_000)],
      outputs,
    });

    const rows = await service.getTxHistory();

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.name)).toEqual(['alpha', 'beta']);
    expect(rows.map((row) => row.amount)).toEqual([-100_000_000, -200_000_000]);
    expect(rows.map((row) => row.fee)).toEqual([30_000, 0]);
  });

  it('splits a batched register transaction into one refund per name', async () => {
    const { service, walletClient, nodeClient } = makeHarness();
    const outputs = [
      output(100_100_000, covenant(6, 'REGISTER', ALPHA_HASH)),
      output(22_000_000, covenant(6, 'REGISTER', BETA_HASH)),
      output(377_850_000),
    ];

    walletClient.get.mockResolvedValueOnce([
      historyEntry('66'.repeat(32), 357_884, 50_000, [entryInput(500_000_000)], outputs),
    ]);
    nodeClient.getTX.mockResolvedValueOnce({
      fee: '0.050000',
      inputs: [
        coinInput(300_000_000, covenant(4, 'REVEAL', ALPHA_HASH)),
        coinInput(200_000_000, covenant(4, 'REVEAL', BETA_HASH)),
      ],
      outputs,
    });
    nodeClient.execute.mockImplementation(async (method: string, params?: unknown[]) => {
      if (method !== 'getnamebyhash') return null;
      if (params?.[0] === ALPHA_HASH) return 'alpha';
      if (params?.[0] === BETA_HASH) return 'beta';
      return null;
    });

    const rows = await service.getTxHistory();

    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.name)).toEqual(['alpha', 'beta']);
    // alpha: 300 locked - 100.1 name value; beta: 200 - 22.
    expect(rows.map((row) => row.amount)).toEqual([199_900_000, 178_000_000]);
    expect(rows.map((row) => row.fee)).toEqual([50_000, 0]);
  });

  it('reports a redeem as a refunded bid', async () => {
    const { service, walletClient, nodeClient } = makeHarness();
    const nameHash = '33'.repeat(32);
    const redeemOutputs = [
      output(38_000_000, covenant(5, 'REDEEM', nameHash)),
      output(16_999_975_600),
    ];

    walletClient.get.mockResolvedValueOnce([
      historyEntry('77'.repeat(32), 355_223, 24_400, [entryInput(17_038_000_000)], redeemOutputs),
    ]);
    // Some nodes omit input coin covenants for older transactions; the
    // REDEEM output value still tells us how much came back.
    nodeClient.getTX.mockResolvedValueOnce({
      fee: '0.024400',
      inputs: [coinInput(17_000_000_000)],
      outputs: redeemOutputs,
    });
    nodeClient.execute.mockImplementation(async (method: string, params?: unknown[]) =>
      method === 'getnamebyhash' && params?.[0] === nameHash ? 'refundedname' : null);

    const rows = await service.getTxHistory();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'redeem',
      name: 'refundedname',
      amount: 38_000_000,
      fee: 24_400,
    });
  });
});

describe('WalletService.deepClean', () => {
  it('calls the hsd wallet HTTP endpoint with the backup acknowledgement', async () => {
    const { service, walletClient } = makeHarness();

    await service.deepClean();

    expect(walletClient.post).toHaveBeenCalledWith('/deepclean', {
      I_HAVE_BACKED_UP_MY_WALLET: true,
    });
    expect(walletClient.execute).not.toHaveBeenCalledWith('deepclean');
  });
});

describe('WalletService.sendToAddress', () => {
  it('sends from the selected wallet instead of the global pointer', async () => {
    const { service, walletClient } = makeHarness();

    await service.sendToAddress(RECIPIENT_ADDRESS, 6_873_700, 'passphrase', { feeRate: 50_000 });

    expect(walletClient.send).toHaveBeenCalledWith(
      WALLET_ID,
      expect.objectContaining({
        outputs: [{ address: RECIPIENT_ADDRESS, value: 6_873_700 }],
        passphrase: 'passphrase',
        rate: 50_000,
        // The recipient receives the exact amount and the fee is added on top.
        subtractFee: false,
      }),
    );
    expect(walletClient.execute).not.toHaveBeenCalledWith('getwalletinfo');
  });

  it('only subtracts the fee from the amount when explicitly requested', async () => {
    const { service, walletClient } = makeHarness();

    await service.sendToAddress(RECIPIENT_ADDRESS, 6_873_700, 'passphrase', {
      feeRate: 50_000,
      subtractFee: true,
    });

    expect(walletClient.send).toHaveBeenCalledWith(
      WALLET_ID,
      expect.objectContaining({ subtractFee: true }),
    );
  });
});
