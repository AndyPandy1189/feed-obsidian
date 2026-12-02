import {
	ArticleUserState,
	createDefaultPluginData,
	createDefaultSyncedData,
	createEmptyArticleState,
	FeedArticle,
	FeedFolder,
	FeedPluginData,
	FeedSettings,
	FeedSubscription,
	LocalFeedMeta,
	ParsedFeed,
	SyncedFeedData,
} from '../types';
import { ArticleCache, AudioCacheStats, CachedTtsAudioRecord, MemoryArticleCache } from './ArticleCache';
import {
	isArticlePinned,
	makeArticleId,
	makeFeedId,
	makeFolderId,
	mergeSyncedData,
	normalizeFeedUrl,
	normalizeSyncedData,
	pruneLocalArticles,
	pruneSyncedData,
} from './merge';

export interface StorageAdapter {
	loadData: () => Promise<unknown>;
	saveData: (data: SyncedFeedData) => Promise<void>;
}

type Listener = () => void;

export class FeedStore {
	private adapter: StorageAdapter;
	private cache: ArticleCache;
	private synced: SyncedFeedData = createDefaultSyncedData();
	private localArticles: Record<string, FeedArticle> = {};
	private localFeedMeta: Record<string, LocalFeedMeta> = {};
	private snapshot: FeedPluginData = createDefaultPluginData();

	private listeners = new Set<Listener>();
	private saveQueue: Promise<void> = Promise.resolve();
	private isSaving = false;
	private lastExternalReloadAt = 0;
	private lastMutationTs = 0;

	constructor(adapter: StorageAdapter, cache?: ArticleCache) {
		this.adapter = adapter;
		this.cache = cache || new MemoryArticleCache();
	}

	private nextTimestamp(): number {
		const now = Date.now();
		this.lastMutationTs = now > this.lastMutationTs ? now : this.lastMutationTs + 1;
		return this.lastMutationTs;
	}

	private rebuildSnapshot(): void {
		const feeds: Record<string, FeedSubscription> = {};
		for (const [id, feed] of Object.entries(this.synced.feeds)) {
			const meta = this.localFeedMeta[id];
			feeds[id] = meta
				? {
						...feed,
						lastFetchedAt: meta.lastFetchedAt,
						lastError: meta.lastError,
					}
				: feed;
		}

		// Local cached articles + synced pinned (starred/saved) articles
		const articles: Record<string, FeedArticle> = {
			...this.localArticles,
			...this.synced.pinnedArticles,
		};

		this.snapshot = {
			schemaVersion: this.synced.schemaVersion,
			settings: this.synced.settings,
			folders: this.synced.folders,
			feeds,
			articles,
			articleStates: this.synced.articleStates,
			lastSyncedAt: this.synced.lastSyncedAt,
		};
	}

	getData(): FeedPluginData {
		return this.snapshot;
	}

	getSyncedData(): SyncedFeedData {
		return this.synced;
	}

	getSettings(): FeedSettings {
		return this.synced.settings;
	}

	getArticleState(articleId: string): ArticleUserState {
		return this.synced.articleStates[articleId] || createEmptyArticleState();
	}

	subscribe(listener: Listener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(): void {
		for (const listener of this.listeners) {
			try {
				listener();
			} catch (err) {
				console.error('[Feed] Store listener error:', err);
			}
		}
	}

	close(): void {
		this.cache.close();
	}

	/**
	 * Loads both synced data.json and local IndexedDB cache.
	 * Automatically migrates legacy v1 data.json (which stored all articles inline)
	 * into IndexedDB and compacts data.json to v2 without losing any articles or states.
	 */
	async load(): Promise<FeedPluginData> {
		const [rawSynced, cached] = await Promise.all([
			this.adapter.loadData(),
			this.cache.loadAll().catch((err) => {
				console.error('[Feed] Failed to open local IndexedDB cache, falling back to memory:', err);
				this.cache = new MemoryArticleCache();
				return { articles: {}, feedMeta: {} };
			}),
		]);

		const { synced, legacyArticles, legacyFeedMeta, wasLegacyV1 } = normalizeSyncedData(rawSynced);

		this.localArticles = { ...legacyArticles, ...cached.articles };
		this.localFeedMeta = { ...legacyFeedMeta, ...cached.feedMeta };

		// Prune local cache against active feeds and settings
		const { kept, removedIds } = pruneLocalArticles(
			this.localArticles,
			synced.feeds,
			synced.articleStates,
			synced.settings.maxArticlesPerFeed
		);
		this.localArticles = kept;

		this.synced = pruneSyncedData(synced, Date.now(), new Set(Object.keys(this.localArticles)));
		this.rebuildSnapshot();

		if (wasLegacyV1) {
			// Persist migrated legacy articles & meta into IndexedDB, then write slim v2 data.json
			const articlesToPersist = Object.values(legacyArticles).filter((a) => Boolean(this.localArticles[a.id]));
			await this.cache.putArticles(articlesToPersist);
			for (const meta of Object.values(legacyFeedMeta)) {
				await this.cache.putFeedMeta(meta);
			}
			this.isSaving = true;
			try {
				await this.adapter.saveData(this.synced);
			} finally {
				this.isSaving = false;
			}
		}

		if (removedIds.length > 0) {
			void this.cache.deleteArticles(removedIds).catch(() => {});
		}

		this.emit();
		return this.snapshot;
	}

	/**
	 * Returns IDs of active feeds that have not been fetched into this device's local cache yet.
	 */
	getUncachedActiveFeedIds(): string[] {
		const result: string[] = [];
		for (const feed of Object.values(this.synced.feeds)) {
			if (feed.deletedAt) continue;
			const meta = this.localFeedMeta[feed.id];
			const hasLocalArticles = Object.values(this.localArticles).some((a) => a.feedId === feed.id);
			if (!meta?.lastFetchedAt && !hasLocalArticles) {
				result.push(feed.id);
			}
		}
		return result;
	}

	/**
	 * Called from Plugin.onExternalSettingsChange() when Obsidian Sync updates data.json.
	 * Merges remote subscriptions, folders, states, and pinned articles without clobbering
	 * local changes or losing this device's IndexedDB cache.
	 */
	async handleExternalChange(): Promise<{ reloaded: boolean; newFeedIds: string[] }> {
		if (this.isSaving) {
			return { reloaded: false, newFeedIds: [] };
		}
		const raw = await this.adapter.loadData();
		const { synced: remote, legacyArticles } = normalizeSyncedData(raw);

		// If an older v1 device wrote inline articles, absorb them into local cache too
		if (Object.keys(legacyArticles).length > 0) {
			const toStore: FeedArticle[] = [];
			for (const [id, article] of Object.entries(legacyArticles)) {
				if (!this.localArticles[id]) {
					this.localArticles[id] = article;
					toStore.push(article);
				}
			}
			if (toStore.length > 0) {
				void this.cache.putArticles(toStore).catch(() => {});
			}
		}

		const merged = mergeSyncedData(
			this.synced,
			remote,
			Date.now(),
			new Set(Object.keys(this.localArticles))
		);

		const { kept, removedIds } = pruneLocalArticles(
			this.localArticles,
			merged.feeds,
			merged.articleStates,
			merged.settings.maxArticlesPerFeed
		);
		this.localArticles = kept;
		if (removedIds.length > 0) {
			void this.cache.deleteArticles(removedIds).catch(() => {});
		}

		this.synced = merged;
		this.lastExternalReloadAt = Date.now();
		this.rebuildSnapshot();
		this.emit();

		return {
			reloaded: true,
			newFeedIds: this.getUncachedActiveFeedIds(),
		};
	}

	getLastExternalReloadAt(): number {
		return this.lastExternalReloadAt;
	}

	/**
	 * Atomically mutates synced data.json state, merges with latest disk state before writing
	 * (to avoid overwriting an incoming Obsidian Sync write), persists compact v2 data.json,
	 * and notifies UI.
	 */
	async mutate(mutator: (draft: SyncedFeedData, now: number) => void): Promise<FeedPluginData> {
		const run = async () => {
			const now = this.nextTimestamp();
			const draft: SyncedFeedData = {
				...this.synced,
				settings: { ...this.synced.settings },
				folders: { ...this.synced.folders },
				feeds: { ...this.synced.feeds },
				pinnedArticles: { ...this.synced.pinnedArticles },
				articleStates: { ...this.synced.articleStates },
			};

			mutator(draft, now);

			// Keep pinnedArticles in sync with starred/saved state using local cache as source
			for (const [articleId, state] of Object.entries(draft.articleStates)) {
				if (isArticlePinned(state)) {
					if (!draft.pinnedArticles[articleId] && this.localArticles[articleId]) {
						draft.pinnedArticles[articleId] = this.localArticles[articleId];
					}
				} else {
					delete draft.pinnedArticles[articleId];
				}
			}

			const localIds = new Set(Object.keys(this.localArticles));
			this.synced = pruneSyncedData(draft, now, localIds);
			this.rebuildSnapshot();
			this.emit();

			this.isSaving = true;
			try {
				const rawDisk = await this.adapter.loadData();
				const { synced: diskData } = normalizeSyncedData(rawDisk);
				const merged = mergeSyncedData(this.synced, diskData, now, localIds);
				this.synced = merged;
				await this.adapter.saveData(merged);
			} finally {
				this.isSaving = false;
			}

			const { kept, removedIds } = pruneLocalArticles(
				this.localArticles,
				this.synced.feeds,
				this.synced.articleStates,
				this.synced.settings.maxArticlesPerFeed
			);
			this.localArticles = kept;
			if (removedIds.length > 0) {
				await this.cache.deleteArticles(removedIds);
			}

			this.rebuildSnapshot();
			this.emit();
		};

		this.saveQueue = this.saveQueue.then(run, run);
		await this.saveQueue;
		return this.snapshot;
	}

	async updateSettings(patch: Partial<FeedSettings>): Promise<void> {
		await this.mutate((draft, now) => {
			draft.settings = {
				...draft.settings,
				...patch,
				updatedAt: now,
			};
		});
	}

	async createFolder(name: string): Promise<FeedFolder> {
		const trimmed = name.trim();
		const id = makeFolderId(trimmed);
		let created!: FeedFolder;

		await this.mutate((draft, now) => {
			const existing = draft.folders[id];
			created = {
				id,
				name: trimmed,
				collapsed: existing?.collapsed ?? false,
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
				deletedAt: undefined,
			};
			draft.folders[id] = created;
		});

		return created;
	}

	async renameFolder(folderId: string, newName: string): Promise<void> {
		const trimmed = newName.trim();
		if (!trimmed) return;
		await this.mutate((draft, now) => {
			const folder = draft.folders[folderId];
			if (!folder || folder.deletedAt) return;
			draft.folders[folderId] = {
				...folder,
				name: trimmed,
				updatedAt: now,
			};
		});
	}

	async toggleFolderCollapsed(folderId: string): Promise<void> {
		await this.mutate((draft, now) => {
			const folder = draft.folders[folderId];
			if (!folder || folder.deletedAt) return;
			draft.folders[folderId] = {
				...folder,
				collapsed: !folder.collapsed,
				updatedAt: now,
			};
		});
	}

	async deleteFolder(folderId: string): Promise<void> {
		await this.mutate((draft, now) => {
			const folder = draft.folders[folderId];
			if (!folder) return;
			draft.folders[folderId] = {
				...folder,
				deletedAt: now,
				updatedAt: now,
			};
			for (const [feedId, feed] of Object.entries(draft.feeds)) {
				if (feed.folderId === folderId && !feed.deletedAt) {
					draft.feeds[feedId] = {
						...feed,
						folderId: null,
						updatedAt: now,
					};
				}
			}
		});
	}

	async upsertFeed(params: {
		url: string;
		title: string;
		folderId: string | null;
		siteUrl?: string;
		faviconUrl?: string;
		description?: string;
	}): Promise<FeedSubscription> {
		const normalizedUrl = normalizeFeedUrl(params.url);
		const id = makeFeedId(normalizedUrl);
		let sub!: FeedSubscription;

		await this.mutate((draft, now) => {
			const existing = draft.feeds[id];
			sub = {
				id,
				url: normalizedUrl,
				title: params.title.trim() || normalizedUrl,
				folderId: params.folderId,
				siteUrl: params.siteUrl ?? existing?.siteUrl,
				faviconUrl: params.faviconUrl ?? existing?.faviconUrl,
				description: params.description ?? existing?.description,
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
				deletedAt: undefined,
			};
			draft.feeds[id] = sub;
		});

		return sub;
	}

	async updateFeed(
		feedId: string,
		patch: Partial<Pick<FeedSubscription, 'title' | 'url' | 'folderId' | 'siteUrl' | 'faviconUrl'>>
	): Promise<void> {
		await this.mutate((draft, now) => {
			const existing = draft.feeds[feedId];
			if (!existing || existing.deletedAt) return;
			draft.feeds[feedId] = {
				...existing,
				...patch,
				url: patch.url ? normalizeFeedUrl(patch.url) : existing.url,
				updatedAt: now,
			};
		});
	}

	async deleteFeed(feedId: string): Promise<void> {
		await this.mutate((draft, now) => {
			const existing = draft.feeds[feedId];
			if (!existing) return;
			draft.feeds[feedId] = {
				...existing,
				deletedAt: now,
				updatedAt: now,
			};
		});
		delete this.localFeedMeta[feedId];
		await this.cache.deleteFeedMeta([feedId]);
	}

	/**
	 * Stores fetched RSS articles in this device's local IndexedDB cache and updates
	 * local lastFetchedAt. Only writes to synced data.json if feed metadata or a
	 * pinned (starred/saved) article actually changed — eliminating Obsidian Sync churn!
	 */
	async ingestParsedFeed(feedId: string, parsed: ParsedFeed): Promise<{ added: number; total: number }> {
		const feed = this.synced.feeds[feedId];
		if (!feed || feed.deletedAt) {
			return { added: 0, total: 0 };
		}

		const now = this.nextTimestamp();
		const maxLen = this.synced.settings.maxContentLength || 80000;
		const maxPerFeed = Math.max(5, this.synced.settings.maxArticlesPerFeed || 50);
		const sortedItems = [...parsed.items]
			.sort((a, b) => (b.publishedAt || now) - (a.publishedAt || now))
			.slice(0, maxPerFeed);

		let added = 0;
		const updatedArticles: FeedArticle[] = [];
		const updatedPinned: FeedArticle[] = [];

		for (const item of sortedItems) {
			const articleId = makeArticleId(feedId, item.guid, item.link, item.title);
			const existing = this.localArticles[articleId] || this.synced.pinnedArticles[articleId];
			if (!existing) {
				added++;
			}

			const contentHtml =
				item.contentHtml.length > maxLen
					? `${item.contentHtml.slice(0, maxLen)}…`
					: item.contentHtml;

			const article: FeedArticle = {
				id: articleId,
				feedId,
				guid: item.guid,
				title: item.title || 'Untitled',
				link: item.link || feed.siteUrl || feed.url,
				author: item.author,
				publishedAt: item.publishedAt || existing?.publishedAt || now,
				fetchedAt: existing?.fetchedAt || now,
				summary: item.summary,
				contentHtml,
				imageUrl: item.imageUrl || existing?.imageUrl,
				categories: item.categories,
				updatedAt: now,
			};

			this.localArticles[articleId] = article;
			updatedArticles.push(article);

			if (isArticlePinned(this.synced.articleStates[articleId])) {
				updatedPinned.push(article);
			}
		}

		// Prune local articles per feed and persist to IndexedDB
		const { kept, removedIds } = pruneLocalArticles(
			this.localArticles,
			this.synced.feeds,
			this.synced.articleStates,
			maxPerFeed
		);
		this.localArticles = kept;

		const meta: LocalFeedMeta = {
			feedId,
			lastFetchedAt: now,
			lastError: undefined,
		};
		this.localFeedMeta[feedId] = meta;

		await Promise.all([
			this.cache.putArticles(updatedArticles.filter((a) => Boolean(this.localArticles[a.id]))),
			this.cache.putFeedMeta(meta),
			removedIds.length > 0 ? this.cache.deleteArticles(removedIds) : Promise.resolve(),
		]);

		// Only touch synced data.json if feed metadata improved or a pinned article changed
		const nextTitle = feed.title && feed.title !== feed.url ? feed.title : parsed.title || feed.url;
		const nextSiteUrl = parsed.siteUrl || feed.siteUrl;
		const nextDesc = parsed.description || feed.description;
		const nextFavicon = parsed.faviconUrl || feed.faviconUrl;

		const feedMetaChanged =
			nextTitle !== feed.title ||
			nextSiteUrl !== feed.siteUrl ||
			nextDesc !== feed.description ||
			nextFavicon !== feed.faviconUrl;

		if (feedMetaChanged || updatedPinned.length > 0) {
			await this.mutate((draft, ts) => {
				const currentFeed = draft.feeds[feedId];
				if (currentFeed && !currentFeed.deletedAt && feedMetaChanged) {
					draft.feeds[feedId] = {
						...currentFeed,
						title: nextTitle,
						siteUrl: nextSiteUrl,
						description: nextDesc,
						faviconUrl: nextFavicon,
						updatedAt: ts,
					};
				}
				for (const pinned of updatedPinned) {
					if (isArticlePinned(draft.articleStates[pinned.id])) {
						draft.pinnedArticles[pinned.id] = pinned;
					}
				}
			});
		} else {
			this.rebuildSnapshot();
			this.emit();
		}

		return { added, total: sortedItems.length };
	}

	/**
	 * Records per-device fetch error locally in IndexedDB without touching data.json.
	 */
	async recordFeedError(feedId: string, errorMessage: string): Promise<void> {
		const feed = this.synced.feeds[feedId];
		if (!feed || feed.deletedAt) return;
		const meta: LocalFeedMeta = {
			feedId,
			lastFetchedAt: this.localFeedMeta[feedId]?.lastFetchedAt,
			lastError: errorMessage,
		};
		this.localFeedMeta[feedId] = meta;
		await this.cache.putFeedMeta(meta);
		this.rebuildSnapshot();
		this.emit();
	}

	async setArticleRead(articleId: string, read: boolean): Promise<void> {
		await this.mutate((draft, now) => {
			const current = draft.articleStates[articleId] || createEmptyArticleState();
			if (current.read === read && current.readUpdatedAt > 0) return;
			draft.articleStates[articleId] = {
				...current,
				read,
				readUpdatedAt: now,
			};
		});
	}

	async markArticlesRead(articleIds: string[], read = true): Promise<void> {
		if (articleIds.length === 0) return;
		await this.mutate((draft, now) => {
			for (const articleId of articleIds) {
				const current = draft.articleStates[articleId] || createEmptyArticleState();
				if (current.read === read && current.readUpdatedAt > 0) continue;
				draft.articleStates[articleId] = {
					...current,
					read,
					readUpdatedAt: now,
				};
			}
		});
	}

	async toggleArticleStarred(articleId: string): Promise<boolean> {
		let nextVal = false;
		await this.mutate((draft, now) => {
			const current = draft.articleStates[articleId] || createEmptyArticleState();
			nextVal = !current.starred;
			draft.articleStates[articleId] = {
				...current,
				starred: nextVal,
				starredUpdatedAt: now,
			};
		});
		return nextVal;
	}

	async setArticleSavedNotePath(articleId: string, notePath: string | undefined): Promise<void> {
		await this.mutate((draft, now) => {
			const current = draft.articleStates[articleId] || createEmptyArticleState();
			draft.articleStates[articleId] = {
				...current,
				savedNotePath: notePath,
				savedUpdatedAt: now,
			};
		});
	}

	/**
	 * Clears savedNotePath on any articles whose saved Markdown note (or its parent folder)
	 * was deleted from the vault. Avoids unnecessary disk writes when unrelated files are deleted.
	 */
	async handleVaultFileDeleted(deletedPath: string): Promise<boolean> {
		const prefix = `${deletedPath}/`;
		const matchingIds = Object.entries(this.synced.articleStates)
			.filter(([, state]) =>
				Boolean(
					state.savedNotePath &&
						(state.savedNotePath === deletedPath || state.savedNotePath.startsWith(prefix))
				)
			)
			.map(([id]) => id);

		if (matchingIds.length === 0) return false;

		await this.mutate((draft, now) => {
			for (const id of matchingIds) {
				const current = draft.articleStates[id];
				if (!current?.savedNotePath) continue;
				if (current.savedNotePath === deletedPath || current.savedNotePath.startsWith(prefix)) {
					draft.articleStates[id] = {
						...current,
						savedNotePath: undefined,
						savedUpdatedAt: now,
					};
				}
			}
		});
		return true;
	}

	/**
	 * Updates savedNotePath when a saved Markdown note (or its parent folder) is renamed/moved.
	 */
	async handleVaultFileRenamed(oldPath: string, newPath: string): Promise<boolean> {
		const oldPrefix = `${oldPath}/`;
		const matchingIds = Object.entries(this.synced.articleStates)
			.filter(([, state]) =>
				Boolean(
					state.savedNotePath &&
						(state.savedNotePath === oldPath || state.savedNotePath.startsWith(oldPrefix))
				)
			)
			.map(([id]) => id);

		if (matchingIds.length === 0) return false;

		await this.mutate((draft, now) => {
			for (const id of matchingIds) {
				const current = draft.articleStates[id];
				if (!current?.savedNotePath) continue;
				if (current.savedNotePath === oldPath) {
					draft.articleStates[id] = {
						...current,
						savedNotePath: newPath,
						savedUpdatedAt: now,
					};
				} else if (current.savedNotePath.startsWith(oldPrefix)) {
					draft.articleStates[id] = {
						...current,
						savedNotePath: `${newPath}/${current.savedNotePath.slice(oldPrefix.length)}`,
						savedUpdatedAt: now,
					};
				}
			}
		});
		return true;
	}

	/**
	 * Cleans up stale savedNotePath references whose files no longer exist in the vault
	 * (e.g., deleted while Obsidian was closed). Uses a grace window so a newly synced
	 * data.json entry from another device isn't cleared before the .md file finishes syncing.
	 */
	async reconcileSavedNotes(
		fileExists: (path: string) => boolean,
		gracePeriodMs = 60_000,
		now = Date.now()
	): Promise<number> {
		const staleIds = Object.entries(this.synced.articleStates)
			.filter(([, state]) => {
				if (!state.savedNotePath) return false;
				if (fileExists(state.savedNotePath)) return false;
				return now - (state.savedUpdatedAt || 0) > gracePeriodMs;
			})
			.map(([id]) => id);

		if (staleIds.length === 0) return 0;

		await this.mutate((draft, mutationNow) => {
			for (const id of staleIds) {
				const current = draft.articleStates[id];
				if (!current?.savedNotePath) continue;
				if (!fileExists(current.savedNotePath)) {
					draft.articleStates[id] = {
						...current,
						savedNotePath: undefined,
						savedUpdatedAt: mutationNow,
					};
				}
			}
		});

		return staleIds.length;
	}

	notifyVaultChangeForSavedPath(filePath: string): void {
		const hasMatch = Object.values(this.synced.articleStates).some(
			(state) => state.savedNotePath === filePath
		);
		if (hasMatch) {
			this.emit();
		}
	}

	async clearOldReadArticles(): Promise<number> {
		const toDelete: string[] = [];
		for (const id of Object.keys(this.localArticles)) {
			const state = this.synced.articleStates[id];
			if (state?.read && !isArticlePinned(state)) {
				delete this.localArticles[id];
				toDelete.push(id);
			}
		}
		if (toDelete.length > 0) {
			await this.cache.deleteArticles(toDelete);
			this.rebuildSnapshot();
			this.emit();
		}
		return toDelete.length;
	}

	async clearLocalCache(): Promise<number> {
		const count = Object.keys(this.localArticles).length;
		this.localArticles = {};
		this.localFeedMeta = {};
		await this.cache.clearAllArticles();
		this.rebuildSnapshot();
		this.emit();
		return count;
	}

	async getCachedTtsAudio(cacheKey: string): Promise<CachedTtsAudioRecord | null> {
		try {
			return await this.cache.getTtsAudio(cacheKey);
		} catch {
			return null;
		}
	}

	async putCachedTtsAudio(
		record: Omit<CachedTtsAudioRecord, 'byteLength' | 'lastAccessedAt'>
	): Promise<void> {
		try {
			await this.cache.putTtsAudio(record);
		} catch (err) {
			console.error('[Feed] Failed caching TTS audio in IndexedDB:', err);
		}
	}

	async getTtsAudioCacheStats(): Promise<AudioCacheStats> {
		try {
			return await this.cache.getTtsAudioStats();
		} catch {
			return { count: 0, bytes: 0 };
		}
	}

	async clearTtsAudioCache(): Promise<number> {
		try {
			return await this.cache.clearTtsAudio();
		} catch {
			return 0;
		}
	}

	estimateSyncedSizeBytes(): number {
		try {
			return new TextEncoder().encode(JSON.stringify(this.synced)).length;
		} catch {
			return JSON.stringify(this.synced).length;
		}
	}

	estimateLocalCacheStats(): { count: number; bytes: number } {
		const count = Object.keys(this.localArticles).length;
		let bytes = 0;
		try {
			bytes = new TextEncoder().encode(JSON.stringify(this.localArticles)).length;
		} catch {
			bytes = JSON.stringify(this.localArticles).length;
		}
		return { count, bytes };
	}

	/** @deprecated Use estimateSyncedSizeBytes() */
	estimateDataSizeBytes(): number {
		return this.estimateSyncedSizeBytes();
	}
}
