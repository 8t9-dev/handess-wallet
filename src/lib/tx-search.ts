import { dollaryDoosToHNS, getUnicodeName } from './name-utils';

/**
 * Transaction history search helpers.
 *
 * Matching is client-side over the loaded history and covers everything a
 * user sees in the table: tx hash, event text, name (ASCII + Unicode),
 * transaction type, block height, amount, fee, status, and date.
 */

export interface SearchableTransaction {
  hash: string;
  height: number | null;
  time: number;
  amount: number;
  fee: number;
  category?: string;
  name?: string;
  event?: string;
  rowId?: string;
}

/** Human-readable transaction type shown in the "TX Type" column. */
export function getTransactionTypeLabel(category: string | undefined, amount: number): string {
  if (category && !['send', 'receive'].includes(category)) {
    return category.charAt(0).toUpperCase() + category.slice(1);
  }
  return amount < 0 ? 'Sent' : 'Received';
}

function amountText(amount: number): string {
  const hns = dollaryDoosToHNS(amount);
  const fixed = hns.toFixed(6);
  const unsigned = fixed.replace(/^[+-]/, '');
  const signed = hns > 0 ? `+${fixed}` : fixed;
  return `${signed}\n${unsigned}`;
}

function dateTexts(timestamp: number): string[] {
  if (!timestamp) return ['pending'];
  const date = new Date(timestamp * 1000);
  if (Number.isNaN(date.getTime())) return [];
  const iso = date.toISOString();
  // Localized display string (what the table shows), ISO timestamp, and
  // date-only forms so "12/26/2026", "2026-12-26" and ISO all match.
  return [date.toLocaleString(), iso, iso.slice(0, 10)];
}

/** Build the lower-cased searchable text blob for one transaction. */
export function buildTransactionSearchText(tx: SearchableTransaction): string {
  const parts: string[] = [
    tx.hash || '',
    tx.event || '',
    tx.name || '',
    tx.name ? (getUnicodeName(tx.name) || '') : '',
    tx.category || '',
    getTransactionTypeLabel(tx.category, tx.amount),
    tx.height != null ? String(tx.height) : '',
    tx.height == null || tx.height <= 0 ? 'unconfirmed' : '',
    amountText(tx.amount),
    tx.fee > 0 ? dollaryDoosToHNS(tx.fee).toFixed(6) : '',
    tx.rowId || '',
    ...dateTexts(tx.time),
  ];
  return parts.filter(Boolean).join('\n').toLowerCase();
}

export function tokenizeTransactionQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export interface IndexedTransaction<T extends SearchableTransaction> {
  tx: T;
  text: string;
}

/**
 * Precompute search text once per loaded history so typing in the search
 * box only scans strings (important with thousands of transactions).
 */
export function createTransactionSearchIndex<T extends SearchableTransaction>(
  transactions: T[],
): IndexedTransaction<T>[] {
  return transactions.map(tx => ({ tx, text: buildTransactionSearchText(tx) }));
}

/**
 * Filter an indexed transaction list by a free-text query.
 *
 * Terms are separated by whitespace and must all match (AND). Each term can
 * match any searchable field (tx hash, event, name ASCII/Unicode, type,
 * height, amount, fee, status, date, row id).
 */
export function filterTransactionSearchIndex<T extends SearchableTransaction>(
  index: IndexedTransaction<T>[],
  query: string,
): T[] {
  const terms = tokenizeTransactionQuery(query);
  if (terms.length === 0) return index.map(entry => entry.tx);
  return index
    .filter(entry => terms.every(term => entry.text.includes(term)))
    .map(entry => entry.tx);
}

/** Convenience wrapper for one-off filtering (tests, small lists). */
export function filterTransactions<T extends SearchableTransaction>(
  transactions: T[],
  query: string,
): T[] {
  return filterTransactionSearchIndex(createTransactionSearchIndex(transactions), query);
}
