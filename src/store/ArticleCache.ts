import { FeedArticle, LocalFeedMeta } from '../types';

export interface ArticleCache {
	loadAll(): Promise<{
		articles: Record<string, FeedArticle>;
		feedMeta: Record<string, LocalFeedMeta>;
	}>;
	putArticles(articles: FeedArticle[]): Promise<void>;
	deleteArticles(articleIds: string[]): Promise<void>;
	putFeedMeta(meta: LocalFeedMeta): Promise<void>;
	deleteFeedMeta(feedIds: string[]): Promise<void>;
	clearAllArticles(): Promise<void>;
	close(): void;
}

const DB_VERSION = 1;
const STORE_ARTICLES = 'articles';
const STORE_FEED_META = 'feedMeta';

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
	});
}

function transactionDone(tx: IDBTransaction): Promise<void> {
	return new Promise((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
		tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
	});
}

/**
 * Vault-scoped IndexedDB cache for fetched RSS articles and per-device fetch metadata.
 * Works natively on Obsidian Desktop (Electron) and Mobile (iOS/Android) without consuming
 * any Obsidian Sync quota.
 */
export class IndexedDbArticleCache implements ArticleCache {
	private dbName: string;
	private dbPromise: Promise<IDBDatabase> | null = null;

	constructor(vaultScopeId: string) {
		const safeScope = vaultScopeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
		this.dbName = `obsidian-feed-cache-${safeScope}`;
	}

	private openDb(): Promise<IDBDatabase> {
		if (this.dbPromise) return this.dbPromise;
		this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
			const req = indexedDB.open(this.dbName, DB_VERSION);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains(STORE_ARTICLES)) {
					const store = db.createObjectStore(STORE_ARTICLES, { keyPath: 'id' });
					store.createIndex('by_feed', 'feedId', { unique: false });
				}
				if (!db.objectStoreNames.contains(STORE_FEED_META)) {
					db.createObjectStore(STORE_FEED_META, { keyPath: 'feedId' });
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => {
				this.dbPromise = null;
				reject(req.error || new Error('Failed to open Feed IndexedDB cache'));
			};
		});
		return this.dbPromise;
	}

	async loadAll(): Promise<{
		articles: Record<string, FeedArticle>;
		feedMeta: Record<string, LocalFeedMeta>;
	}> {
		const db = await this.openDb();
		const tx = db.transaction([STORE_ARTICLES, STORE_FEED_META], 'readonly');
		const [articleRows, metaRows] = await Promise.all([
			requestToPromise(tx.objectStore(STORE_ARTICLES).getAll() as IDBRequest<FeedArticle[]>),
			requestToPromise(tx.objectStore(STORE_FEED_META).getAll() as IDBRequest<LocalFeedMeta[]>),
		]);

		const articles: Record<string, FeedArticle> = {};
		for (const row of articleRows || []) {
			if (row && row.id) articles[row.id] = row;
		}
		const feedMeta: Record<string, LocalFeedMeta> = {};
		for (const row of metaRows || []) {
			if (row && row.feedId) feedMeta[row.feedId] = row;
		}
		return { articles, feedMeta };
	}

	async putArticles(articles: FeedArticle[]): Promise<void> {
		if (articles.length === 0) return;
		const db = await this.openDb();
		const tx = db.transaction(STORE_ARTICLES, 'readwrite');
		const store = tx.objectStore(STORE_ARTICLES);
		for (const article of articles) {
			store.put(article);
		}
		await transactionDone(tx);
	}

	async deleteArticles(articleIds: string[]): Promise<void> {
		if (articleIds.length === 0) return;
		const db = await this.openDb();
		const tx = db.transaction(STORE_ARTICLES, 'readwrite');
		const store = tx.objectStore(STORE_ARTICLES);
		for (const id of articleIds) {
			store.delete(id);
		}
		await transactionDone(tx);
	}

	async putFeedMeta(meta: LocalFeedMeta): Promise<void> {
		const db = await this.openDb();
		const tx = db.transaction(STORE_FEED_META, 'readwrite');
		tx.objectStore(STORE_FEED_META).put(meta);
		await transactionDone(tx);
	}

	async deleteFeedMeta(feedIds: string[]): Promise<void> {
		if (feedIds.length === 0) return;
		const db = await this.openDb();
		const tx = db.transaction(STORE_FEED_META, 'readwrite');
		const store = tx.objectStore(STORE_FEED_META);
		for (const id of feedIds) {
			store.delete(id);
		}
		await transactionDone(tx);
	}

	async clearAllArticles(): Promise<void> {
		const db = await this.openDb();
		const tx = db.transaction([STORE_ARTICLES, STORE_FEED_META], 'readwrite');
		tx.objectStore(STORE_ARTICLES).clear();
		tx.objectStore(STORE_FEED_META).clear();
		await transactionDone(tx);
	}

	close(): void {
		if (this.dbPromise) {
			void this.dbPromise.then((db) => db.close()).catch(() => {});
			this.dbPromise = null;
		}
	}
}

/**
 * In-memory fallback used in Node.js unit tests or environments without IndexedDB.
 */
export class MemoryArticleCache implements ArticleCache {
	private articles: Record<string, FeedArticle> = {};
	private feedMeta: Record<string, LocalFeedMeta> = {};

	async loadAll(): Promise<{
		articles: Record<string, FeedArticle>;
		feedMeta: Record<string, LocalFeedMeta>;
	}> {
		return {
			articles: structuredClone(this.articles),
			feedMeta: structuredClone(this.feedMeta),
		};
	}

	async putArticles(articles: FeedArticle[]): Promise<void> {
		for (const article of articles) {
			this.articles[article.id] = structuredClone(article);
		}
	}

	async deleteArticles(articleIds: string[]): Promise<void> {
		for (const id of articleIds) {
			delete this.articles[id];
		}
	}

	async putFeedMeta(meta: LocalFeedMeta): Promise<void> {
		this.feedMeta[meta.feedId] = structuredClone(meta);
	}

	async deleteFeedMeta(feedIds: string[]): Promise<void> {
		for (const id of feedIds) {
			delete this.feedMeta[id];
		}
	}

	async clearAllArticles(): Promise<void> {
		this.articles = {};
		this.feedMeta = {};
	}

	close(): void {
		// No-op
	}
}

export function createArticleCache(vaultScopeId: string): ArticleCache {
	if (typeof indexedDB !== 'undefined') {
		return new IndexedDbArticleCache(vaultScopeId);
	}
	return new MemoryArticleCache();
}
