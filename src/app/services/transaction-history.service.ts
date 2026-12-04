import { Injectable, inject } from '@angular/core';
import BigNumber from 'bignumber.js';
import { ApiService } from './api.service';
import { AddressBookService } from './address-book.service';
import { WalletTransaction, sortTransactions } from '../models/transaction.model';

/** Per the wallet survey, most people run a handful of accounts; 25 each is plenty. */
export const HISTORY_PER_ACCOUNT = 25;

const DB_NAME = 'naultcore-transaction-history';
const DB_VERSION = 1;
const STORE = 'history';

/** IndexedDB is an optimisation only; never let it gate the page. */
const DB_TIMEOUT_MS = 2000;

interface CachedAccountHistory {
  accountId: string;
  /** Raw `account_history` rows, already reduced to what we store. */
  rows: StoredRow[];
}

interface StoredRow {
  hash: string;
  subtype: string;
  amount: string;
  account: string | null;
  link_as_account: string | null;
  /** Nano block link: for receives this is the source send block hash. */
  link?: string | null;
  local_timestamp: string | null;
  height: string | null;
  confirmed?: boolean;
}

/** bignumber.js v5 throws on unparseable input; a node value must not do that. */
function toRawAmount(value: unknown): BigNumber {
  try {
    return new BigNumber(typeof value === 'string' ? value : String(value ?? 0)).abs();
  } catch {
    return new BigNumber(0);
  }
}

/**
 * Transaction history with an IndexedDB cache and in-flight request coalescing.
 *
 * Two properties of Nano make aggressive caching correct rather than merely
 * convenient: a confirmed block is immutable, and `account_history` is
 * append-only for a given account. So a row already held for an account can
 * never change, and re-fetching it only ever burns an RPC round trip.
 */
@Injectable()
export class TransactionHistoryService {
  private readonly api = inject(ApiService);
  private readonly addressBook = inject(AddressBookService);

  /** accountId -> in-flight promise, so N callers cause one request. */
  private readonly inFlight = new Map<string, Promise<StoredRow[]>>();
  /** Per-account memory mirror, so repeat views skip IndexedDB entirely. */
  private readonly memory = new Map<string, StoredRow[]>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private dbUnavailable = false;

  /** Rows currently held per account, merged newest-first. */
  async rowsFor(accountId: string, frontier?: string): Promise<StoredRow[]> {
    if (!accountId) return [];

    const cachedRows = this.readCache(accountId);
    try {
      // A freshly reconciled frontier can prove that the cached head is
      // current. Without that evidence, fetch alongside the bounded disk read.
      if (frontier) {
        const cached = await cachedRows;
        if (cached[0]?.hash.toUpperCase() === frontier.toUpperCase()) return cached;
      }
      return await this.fetchRows(accountId, cachedRows, frontier);
    } catch {
      return sortRows(dedupeByHash(await cachedRows));
    }
  }

  async rowsForAccounts(
    accountIds: ReadonlyArray<string>,
    frontiers?: ReadonlyMap<string, string>,
  ): Promise<Map<string, StoredRow[]>> {
    const unique = Array.from(new Set(accountIds.filter(Boolean)));
    const results = await Promise.all(
      unique.map(async id => [id, await this.rowsFor(id, frontiers?.get(id))] as const),
    );
    return new Map(results);
  }

  /** Reads persisted history without waiting for the node refresh to finish. */
  async cachedRowsForAccounts(accountIds: ReadonlyArray<string>): Promise<Map<string, StoredRow[]>> {
    const unique = Array.from(new Set(accountIds.filter(Boolean)));
    const results = await Promise.all(
      unique.map(async id => [id, await this.readCache(id)] as const),
    );
    return new Map(results);
  }

  /** Normalizes stored rows plus pending blocks into one table-ready list. */
  toTransactions(
    rows: ReadonlyArray<StoredRow>,
    accountId: string,
    accountLabel: string,
    pendingBlocks: ReadonlyArray<{ hash: string; account: string; amount: string; source: string }> = [],
  ): WalletTransaction[] {
    const label = (id: string | null): string | null => {
      if (!id) return null;
      const name = this.addressBook.getAccountName(id);
      return name && name !== id ? name : null;
    };

    const history: WalletTransaction[] = rows.map(row => {
      const isSend = row.subtype === 'send';
      // For a send the node reports the recipient as link_as_account; for a
      // receive the counterparty is the block it linked to.
      const counterparty = row.link_as_account ?? row.account;
      return {
        hash: row.hash,
        ...((row.subtype === 'receive' || row.subtype === 'open') && row.link ? { sourceHash: row.link } : {}),
        accountId,
        accountLabel,
        direction: isSend ? 'sent' : 'received',
        amount: toRawAmount(row.amount),
        counterparty: counterparty && counterparty !== accountId ? counterparty : null,
        counterpartyLabel: label(counterparty),
        timestamp: row.local_timestamp ? Number(row.local_timestamp) : null,
        status: row.confirmed === false ? 'unconfirmed' : 'confirmed',
        height: row.height ? Number(row.height) : null,
      };
    });

    // Pending receivables are real incoming value that has not been claimed
    // yet. They belong in the same table so a payment cannot look lost.
    const pending: WalletTransaction[] = pendingBlocks
      .filter(block => block.account === accountId)
      .map(block => ({
        hash: block.hash,
        sourceHash: block.hash,
        accountId,
        accountLabel,
        direction: 'received' as const,
        amount: toRawAmount(block.amount),
        counterparty: block.source && block.source !== accountId ? block.source : null,
        counterpartyLabel: label(block.source),
        timestamp: null,
        status: 'pending' as const,
        height: null,
      }));

    // A block that is pending here may already be confirmed in a row we hold.
    const confirmedHashes = new Set(history.filter(row => row.status === 'confirmed').flatMap(t => [t.hash, t.sourceHash].filter((hash): hash is string => !!hash)));
    return sortTransactions([
      ...pending.filter(t => !confirmedHashes.has(t.hash)),
      ...history,
    ]);
  }

  private async fetchRows(accountId: string, cachedRows: Promise<StoredRow[]>, frontier?: string): Promise<StoredRow[]> {
    const existing = this.inFlight.get(accountId);
    if (existing) return existing;

    const request = (async () => {
      let response: Awaited<ReturnType<ApiService['accountHistory']>> | undefined;
      const cachedHead = frontier ? (await cachedRows)[0]?.hash : undefined;
      if (cachedHead) {
        // Walk forward from the cached head, excluding that already stored block.
        // If the node cannot bridge the gap in one page, fetch the latest window.
        try {
          const delta = await this.api.accountHistory(accountId, HISTORY_PER_ACCOUNT, true, 1, true, cachedHead);
          if (Array.isArray(delta?.history)
            && delta.history.some(row => row.hash?.toUpperCase() === frontier?.toUpperCase())) {
            response = delta;
          }
        } catch {
          // A pruned or changed node may not recognize a historical anchor.
        }
      }
      response ??= await this.api.accountHistory(accountId, HISTORY_PER_ACCOUNT, true);
      const history = Array.isArray(response?.history) ? response.history : [];
      const rows = history.map((entry: any): StoredRow => ({
        hash: entry.hash ?? '',
        subtype: entry.subtype ?? entry.type ?? 'send',
        amount: String(entry.amount ?? 0),
        account: entry.account ?? null,
        link_as_account: entry.link_as_account ?? null,
        link: entry.link ?? null,
        local_timestamp: entry.local_timestamp ? String(entry.local_timestamp) : null,
        height: entry.height != null ? String(entry.height) : null,
        confirmed: entry.confirmed === true || entry.confirmed === 'true',
      })).filter(row => !!row.hash);

      const merged = sortRows(dedupeByHash([...rows, ...await cachedRows]));
      const immutable = merged.filter(row => row.confirmed === true);
      this.memory.set(accountId, immutable);
      void this.writeCache(accountId, immutable);
      return merged;
    })().finally(() => this.inFlight.delete(accountId));

    this.inFlight.set(accountId, request);
    return request;
  }

  // --- Cache -------------------------------------------------------------

  private async readCache(accountId: string): Promise<StoredRow[]> {
    const inMemory = this.memory.get(accountId);
    if (inMemory) return inMemory;

    const db = await this.openDb();
    if (!db) return [];

    try {
      const record = await withCacheTimeout(new Promise<CachedAccountHistory | undefined>((resolve, reject) => {
        const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(accountId);
        request.onsuccess = () => resolve(request.result as CachedAccountHistory | undefined);
        request.onerror = () => reject(request.error);
      }), undefined);
      // Older cache records did not distinguish confirmed and mutable rows.
      const rows = record?.rows.filter(row => row.confirmed === true) ?? [];
      const latest = this.memory.get(accountId);
      if (latest) return latest;
      if (rows.length) this.memory.set(accountId, rows);
      return rows;
    } catch {
      return [];
    }
  }

  private async writeCache(accountId: string, rows: StoredRow[]): Promise<void> {
    const db = await this.openDb();
    if (!db) return;

    try {
      await withCacheTimeout(new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({ accountId, rows } satisfies CachedAccountHistory);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      }), undefined);
    } catch {
      // A full or unavailable database must never break the page.
    }
  }

  private async openDb(): Promise<IDBDatabase | null> {
    if (this.dbUnavailable) return null;
    if (this.dbPromise) return this.dbPromise;

    const opening = this.openDbUnguarded();
    this.dbPromise = withCacheTimeout(opening, null).then(db => {
      if (!db) {
        this.dbUnavailable = true;
        void opening.then(lateDb => lateDb?.close());
      }
      return db;
    });

    return this.dbPromise;
  }

  private openDbUnguarded(): Promise<IDBDatabase | null> {
    return new Promise<IDBDatabase | null>(resolve => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch {
        resolve(null);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'accountId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        // Private browsing and some embedded webviews refuse IndexedDB.
        this.dbUnavailable = true;
        resolve(null);
      };
      request.onblocked = () => resolve(null);
    });
  }
}

async function withCacheTimeout<T>(operation: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>(resolve => {
    timer = setTimeout(() => resolve(fallback), DB_TIMEOUT_MS);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function dedupeByHash(rows: ReadonlyArray<StoredRow>): StoredRow[] {
  const seen = new Set<string>();
  const out: StoredRow[] = [];
  for (const row of rows) {
    if (row.hash && !seen.has(row.hash)) {
      seen.add(row.hash);
      out.push(row);
    }
  }
  return out;
}

function sortRows(rows: ReadonlyArray<StoredRow>): StoredRow[] {
  return [...rows].sort((a, b) => {
    const aTime = a.local_timestamp ? Number(a.local_timestamp) : 0;
    const bTime = b.local_timestamp ? Number(b.local_timestamp) : 0;
    if (aTime === bTime) return 0;
    return bTime - aTime;
  });
}
