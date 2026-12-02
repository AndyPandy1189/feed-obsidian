import { FeedArticle, LocalFeedMeta } from '../types';
import type { SpeechEnvelopeAnalysis } from '../services/audioAligner';

export interface CachedTtsAudioRecord {
	cacheKey: string;
	articleId: string;
	bytes: ArrayBuffer;
	mimeType: string;
	envelope?: SpeechEnvelopeAnalysis;
	byteLength: number;
	lastAccessedAt: number;
}

export interface AudioCacheStats {
	count: number;
	bytes: number;
}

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
	getTtsAudio(cacheKey: string): Promise<CachedTtsAudioRecord | null>;
	putTtsAudio(record: Omit<CachedTtsAudioRecord, 'byteLength' | 'lastAccessedAt'>): Promise<void>;
	getTtsAudioStats(): Promise<AudioCacheStats>;
	clearTtsAudio(): Promise<number>;
	close(): void;
}

const DB_VERSION = 2;
const STORE_ARTICLES = 'articles';
const STORE_FEED_META = 'feedMeta';
const STORE_TTS_AUDIO = 'ttsAudio';

// Cap local audio cache per device (~40 MB or 60 sections, LRU-evicted, zero Obsidian Sync impact)
export const MAX_TTS_CACHE_BYTES = 40 * 1024 * 1024;
export const MAX_TTS_CACHE_ENTRIES = 60;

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
 * Vault-scoped IndexedDB cache for fetched RSS articles, per-device fetch metadata,
 * and locally cached Gemini TTS audio sections (LRU-pruned, never touches Obsidian Sync).
 */
export class IndexedDbArticleCache implements ArticleCache {
	private dbName: string;
	private dbPromise: Promise<IDBDatabase> | null = null;
	private maxAudioBytes: number;
	private maxAudioEntries: number;

	constructor(
		vaultScopeId: string,
		maxAudioBytes = MAX_TTS_CACHE_BYTES,
		maxAudioEntries = MAX_TTS_CACHE_ENTRIES
	) {
		const safeScope = vaultScopeId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'default';
		this.dbName = `obsidian-feed-cache-${safeScope}`;
		this.maxAudioBytes = maxAudioBytes;
		this.maxAudioEntries = maxAudioEntries;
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
				if (!db.objectStoreNames.contains(STORE_TTS_AUDIO)) {
					const audioStore = db.createObjectStore(STORE_TTS_AUDIO, { keyPath: 'cacheKey' });
					audioStore.createIndex('by_accessed', 'lastAccessedAt', { unique: false });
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

	async getTtsAudio(cacheKey: string): Promise<CachedTtsAudioRecord | null> {
		const db = await this.openDb();
		const tx = db.transaction(STORE_TTS_AUDIO, 'readwrite');
		const store = tx.objectStore(STORE_TTS_AUDIO);
		const record = (await requestToPromise(store.get(cacheKey) as IDBRequest<CachedTtsAudioRecord | undefined>)) || null;
		if (record) {
			record.lastAccessedAt = Date.now();
			store.put(record);
		}
		await transactionDone(tx);
		return record;
	}

	async putTtsAudio(record: Omit<CachedTtsAudioRecord, 'byteLength' | 'lastAccessedAt'>): Promise<void> {
		const db = await this.openDb();
		const tx = db.transaction(STORE_TTS_AUDIO, 'readwrite');
		const store = tx.objectStore(STORE_TTS_AUDIO);
		const fullRecord: CachedTtsAudioRecord = {
			...record,
			byteLength: record.bytes.byteLength,
			lastAccessedAt: Date.now(),
		};
		store.put(fullRecord);

		// LRU prune oldest cached sections if over byte or entry limits
		const all = (await requestToPromise(store.getAll() as IDBRequest<CachedTtsAudioRecord[]>)) || [];
		let totalBytes = all.reduce((sum, r) => sum + (r.byteLength || r.bytes?.byteLength || 0), 0);
		if (totalBytes > this.maxAudioBytes || all.length > this.maxAudioEntries) {
			all.sort((a, b) => (a.lastAccessedAt || 0) - (b.lastAccessedAt || 0));
			let remainingCount = all.length;
			for (const entry of all) {
				if (totalBytes <= this.maxAudioBytes && remainingCount <= this.maxAudioEntries) {
					break;
				}
				if (entry.cacheKey === fullRecord.cacheKey) continue;
				store.delete(entry.cacheKey);
				totalBytes -= entry.byteLength || entry.bytes?.byteLength || 0;
				remainingCount -= 1;
			}
		}

		await transactionDone(tx);
	}

	async getTtsAudioStats(): Promise<AudioCacheStats> {
		const db = await this.openDb();
		const tx = db.transaction(STORE_TTS_AUDIO, 'readonly');
		const all = (await requestToPromise(tx.objectStore(STORE_TTS_AUDIO).getAll() as IDBRequest<CachedTtsAudioRecord[]>)) || [];
		let bytes = 0;
		for (const entry of all) {
			bytes += entry.byteLength || entry.bytes?.byteLength || 0;
		}
		return { count: all.length, bytes };
	}

	async clearTtsAudio(): Promise<number> {
		const db = await this.openDb();
		const tx = db.transaction(STORE_TTS_AUDIO, 'readwrite');
		const store = tx.objectStore(STORE_TTS_AUDIO);
		const count = await requestToPromise(store.count());
		store.clear();
		await transactionDone(tx);
		return count;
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
	private ttsAudio = new Map<string, CachedTtsAudioRecord>();
	private maxAudioBytes: number;
	private maxAudioEntries: number;
	private accessSeq = 0;

	constructor(maxAudioBytes = MAX_TTS_CACHE_BYTES, maxAudioEntries = MAX_TTS_CACHE_ENTRIES) {
		this.maxAudioBytes = maxAudioBytes;
		this.maxAudioEntries = maxAudioEntries;
	}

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

	async getTtsAudio(cacheKey: string): Promise<CachedTtsAudioRecord | null> {
		const entry = this.ttsAudio.get(cacheKey);
		if (!entry) return null;
		entry.lastAccessedAt = Date.now() + ++this.accessSeq;
		return {
			...entry,
			bytes: entry.bytes.slice(0),
		};
	}

	async putTtsAudio(record: Omit<CachedTtsAudioRecord, 'byteLength' | 'lastAccessedAt'>): Promise<void> {
		const full: CachedTtsAudioRecord = {
			...record,
			bytes: record.bytes.slice(0),
			byteLength: record.bytes.byteLength,
			lastAccessedAt: Date.now() + ++this.accessSeq,
		};
		this.ttsAudio.set(full.cacheKey, full);

		let totalBytes = 0;
		for (const r of this.ttsAudio.values()) totalBytes += r.byteLength;

		if (totalBytes > this.maxAudioBytes || this.ttsAudio.size > this.maxAudioEntries) {
			const sorted = Array.from(this.ttsAudio.values()).sort(
				(a, b) => a.lastAccessedAt - b.lastAccessedAt
			);
			for (const entry of sorted) {
				if (totalBytes <= this.maxAudioBytes && this.ttsAudio.size <= this.maxAudioEntries) {
					break;
				}
				if (entry.cacheKey === full.cacheKey) continue;
				this.ttsAudio.delete(entry.cacheKey);
				totalBytes -= entry.byteLength;
			}
		}
	}

	async getTtsAudioStats(): Promise<AudioCacheStats> {
		let bytes = 0;
		for (const r of this.ttsAudio.values()) bytes += r.byteLength;
		return { count: this.ttsAudio.size, bytes };
	}

	async clearTtsAudio(): Promise<number> {
		const count = this.ttsAudio.size;
		this.ttsAudio.clear();
		return count;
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
