import { describe, expect, it } from 'vitest';
import {
  buildTransactionSearchText,
  createTransactionSearchIndex,
  filterTransactionSearchIndex,
  filterTransactions,
  getTransactionTypeLabel,
  tokenizeTransactionQuery,
  type SearchableTransaction,
} from '../tx-search';

const TXS: SearchableTransaction[] = [
  {
    hash: 'e697d959b9a439d6bc54167fd578c49b20b432911939fc39bc8e42f200c598ff2',
    height: -1,
    time: 1798289316, // 2026-12-26T12:48:36Z
    amount: 100_000,
    fee: 24_400,
    category: 'redeem',
    name: 'snok',
    event: 'Redeem bid for snok',
    rowId: 'row-1',
  },
  {
    hash: '2d955dce843c2fd1c41d6bd0a85a55e4d1e6f7f6f3a2b1c0d9e8f7a6b5c4d3e2',
    height: 361_759,
    time: 1798282757, // 2026-12-26T10:59:17Z
    amount: 0,
    fee: 43_000,
    category: 'update',
    name: 'xn--armstrong-3d95h',
    event: 'Update DNS for xn--armstrong-3d95h',
    rowId: 'row-2',
  },
  {
    hash: '804c1eb881fab006380523059085f84b53492e83c7e9bc097f8e138dfe0ad88d',
    height: 361_666,
    time: 1798270000, // 2026-12-26T07:26:40Z
    amount: -22_990_000,
    fee: 21_300,
    category: 'register',
    name: 'xn--fi8hha',
    event: 'Register xn--fi8hha',
    rowId: 'row-3',
  },
];

describe('getTransactionTypeLabel', () => {
  it('uses Sent/Received for plain transfers based on amount sign', () => {
    expect(getTransactionTypeLabel('send', -10)).toBe('Sent');
    expect(getTransactionTypeLabel('receive', 10)).toBe('Received');
    expect(getTransactionTypeLabel(undefined, -10)).toBe('Sent');
    expect(getTransactionTypeLabel(undefined, 0)).toBe('Received');
  });

  it('capitalizes covenant categories and leaves them independent of amount', () => {
    expect(getTransactionTypeLabel('redeem', 100_000)).toBe('Redeem');
    expect(getTransactionTypeLabel('update', 0)).toBe('Update');
    expect(getTransactionTypeLabel('register', -1)).toBe('Register');
  });
});

describe('tokenizeTransactionQuery', () => {
  it('splits on whitespace, trims, lowercases', () => {
    expect(tokenizeTransactionQuery('  Redeem   SNOK  ')).toEqual(['redeem', 'snok']);
    expect(tokenizeTransactionQuery('   ')).toEqual([]);
  });
});

describe('filterTransactions', () => {
  it('returns all transactions for an empty or whitespace query', () => {
    expect(filterTransactions(TXS, '')).toHaveLength(3);
    expect(filterTransactions(TXS, '   ')).toHaveLength(3);
  });

  it('matches the name (ASCII) and event text case-insensitively', () => {
    expect(filterTransactions(TXS, 'snok').map(tx => tx.rowId)).toEqual(['row-1']);
    expect(filterTransactions(TXS, 'SNOK').map(tx => tx.rowId)).toEqual(['row-1']);
  });

  it('matches the decoded Unicode form of a punycode name', () => {
    expect(filterTransactions(TXS, 'armstrong💙').map(tx => tx.rowId)).toEqual(['row-2']);
  });

  it('matches a partial transaction hash', () => {
    expect(filterTransactions(TXS, '804c1eb881fa').map(tx => tx.rowId)).toEqual(['row-3']);
    expect(filterTransactions(TXS, 'E697D959B9A4').map(tx => tx.rowId)).toEqual(['row-1']);
  });

  it('matches the displayed transaction type label and raw category', () => {
    expect(filterTransactions(TXS, 'Redeem').map(tx => tx.rowId)).toEqual(['row-1']);
    expect(filterTransactions(TXS, 'update').map(tx => tx.rowId)).toEqual(['row-2']);
    expect(filterTransactions(TXS, 'register').map(tx => tx.rowId)).toEqual(['row-3']);
  });

  it('matches block height, unconfirmed status, and row id', () => {
    expect(filterTransactions(TXS, '361759').map(tx => tx.rowId)).toEqual(['row-2']);
    expect(filterTransactions(TXS, 'unconfirmed').map(tx => tx.rowId)).toEqual(['row-1']);
    expect(filterTransactions(TXS, 'row-3').map(tx => tx.rowId)).toEqual(['row-3']);
  });

  it('matches amounts and fees in HNS', () => {
    expect(filterTransactions(TXS, '0.100000').map(tx => tx.rowId)).toEqual(['row-1']);
    expect(filterTransactions(TXS, '22.99').map(tx => tx.rowId)).toEqual(['row-3']);
    expect(filterTransactions(TXS, '0.0213').map(tx => tx.rowId)).toEqual(['row-3']);
  });

  it('matches ISO and date-only dates', () => {
    expect(filterTransactions(TXS, '2026-12-26').map(tx => tx.rowId)).toEqual([
      'row-1',
      'row-2',
      'row-3',
    ]);
    expect(filterTransactions(TXS, '2026-12-26T07:26').map(tx => tx.rowId)).toEqual(['row-3']);
  });

  it('requires every whitespace-separated term to match (AND)', () => {
    expect(filterTransactions(TXS, 'update armstrong').map(tx => tx.rowId)).toEqual(['row-2']);
    expect(filterTransactions(TXS, 'update snok')).toEqual([]);
    expect(filterTransactions(TXS, 'redeem 361759')).toEqual([]);
  });

  it('returns an empty list when nothing matches', () => {
    expect(filterTransactions(TXS, 'no-such-transaction')).toEqual([]);
  });
});

describe('transaction search index', () => {
  it('precomputes lower-cased text and filters in original order', () => {
    const index = createTransactionSearchIndex(TXS);
    expect(index).toHaveLength(3);
    expect(index[0].text).toContain('redeem bid for snok');
    expect(index[0].text).toBe(index[0].text.toLowerCase());

    expect(filterTransactionSearchIndex(index, '2026-12-26').map(tx => tx.rowId)).toEqual([
      'row-1',
      'row-2',
      'row-3',
    ]);
    expect(filterTransactionSearchIndex(index, '').map(tx => tx.rowId)).toEqual([
      'row-1',
      'row-2',
      'row-3',
    ]);
  });

  it('builds searchable text with unicode and unconfirmed status fields', () => {
    const text = buildTransactionSearchText(TXS[1]);
    expect(text).toContain('xn--armstrong-3d95h');
    expect(text).toContain('armstrong💙');
    expect(text).toContain('361759');
    expect(buildTransactionSearchText(TXS[0])).toContain('unconfirmed');
  });
});
