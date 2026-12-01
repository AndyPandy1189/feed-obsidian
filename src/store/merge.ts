import {
	ArticleUserState,
	CURRENT_SCHEMA_VERSION,
	createDefaultPluginData,
	createDefaultSyncedData,
	DEFAULT_FEED_SETTINGS,
	FeedArticle,
	FeedFolder,
	FeedPluginData,
	FeedSettings,
	FeedSubscription,
	LocalFeedMeta,
	SyncedFeedData,
} from '../types';

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const ORPHAN_STATE_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

/**
 * Deterministic 64-bit hex hash (two independent 32-bit FNV-1a passes)
 * so two devices fetching the same RSS feed independently generate identical IDs.
 */
export function stableHashId(prefix: string, input: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < input.length; i++) {
		const ch = input.charCodeAt(i);
		h1 ^= ch;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= ch + i;
		h2 = Math.imul(h2, 0x85ebca6b);
	}
	const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
	const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
	return `${prefix}_${hex1}${hex2}`;
}

export function normalizeFeedUrl(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	try {
		const parsed = new URL(trimmed);
		parsed.hash = '';
		let href = parsed.toString();
		if (href.endsWith('/') && parsed.pathname === '/') {
			href = href.slice(0, -1);
		}
		return href;
	} catch {
		return trimmed;
	}
}

export function makeFeedId(url: string): string {
	return stableHashId('feed', normalizeFeedUrl(url).toLowerCase());
}

export function makeFolderId(name: string): string {
	return stableHashId('folder', name.trim().toLowerCase());
}

export function makeArticleId(feedId: string, guid?: string, link?: string, title?: string): string {
	const key = (guid && guid.trim()) || (link && link.trim()) || (title && title.trim()) || '';
	return stableHashId('art', `${feedId}::${key}`);
}

export function isArticlePinned(state: ArticleUserState | undefined): boolean {
	return Boolean(state && (state.starred || state.savedNotePath));
}

export function stripLocalFeedFields(feed: FeedSubscription): FeedSubscription {
	const { lastFetchedAt: _lf, lastError: _le, ...syncedFeed } = feed;
	return syncedFeed;
}

export interface NormalizedLoadResult {
	synced: SyncedFeedData;
	legacyArticles: Record<string, FeedArticle>;
	legacyFeedMeta: Record<string, LocalFeedMeta>;
	wasLegacyV1: boolean;
}

/**
 * Normalizes data loaded from data.json (supporting both legacy v1 and hybrid v2).
 * Extracts any legacy v1 articles and per-feed fetch status so FeedStore can migrate
 * them into local IndexedDB without losing data.
 */
export function normalizeSyncedData(raw: unknown): NormalizedLoadResult {
	const base = createDefaultSyncedData();
	if (!raw || typeof raw !== 'object') {
		return {
			synced: base,
			legacyArticles: {},
			legacyFeedMeta: {},
			wasLegacyV1: false,
		};
	}

	const obj = raw as Partial<SyncedFeedData>;
	const loadedSchemaVersion = typeof obj.schemaVersion === 'number' ? obj.schemaVersion : 1;
	const settings: FeedSettings = {
		...DEFAULT_FEED_SETTINGS,
		...(obj.settings && typeof obj.settings === 'object' ? obj.settings : {}),
	};

	// Migration to schema v3 (v0.1.2): default markReadOnOpen to manual user action
	if (loadedSchemaVersion < 3 && settings.markReadOnOpen) {
		settings.markReadOnOpen = false;
	}

	const rawFeeds = obj.feeds && typeof obj.feeds === 'object' ? obj.feeds : {};
	const feeds: Record<string, FeedSubscription> = {};
	const legacyFeedMeta: Record<string, LocalFeedMeta> = {};

	for (const [id, feed] of Object.entries(rawFeeds)) {
		if (!feed) continue;
		if (feed.lastFetchedAt || feed.lastError) {
			legacyFeedMeta[id] = {
				feedId: id,
				lastFetchedAt: feed.lastFetchedAt,
				lastError: feed.lastError,
			};
		}
		feeds[id] = stripLocalFeedFields(feed);
	}

	const articleStates =
		obj.articleStates && typeof obj.articleStates === 'object' ? { ...obj.articleStates } : {};
	const pinnedArticles: Record<string, FeedArticle> =
		obj.pinnedArticles && typeof obj.pinnedArticles === 'object' ? { ...obj.pinnedArticles } : {};

	const legacyArticles: Record<string, FeedArticle> =
		obj.articles && typeof obj.articles === 'object' ? { ...obj.articles } : {};
	const hasLegacyArticles = Object.keys(legacyArticles).length > 0;
	const wasLegacyV1 =
		hasLegacyArticles ||
		Object.keys(legacyFeedMeta).length > 0 ||
		loadedSchemaVersion < CURRENT_SCHEMA_VERSION;

	// Preserve any starred/saved articles from legacy v1 data into pinnedArticles
	if (hasLegacyArticles) {
		for (const [id, article] of Object.entries(legacyArticles)) {
			if (isArticlePinned(articleStates[id]) && !pinnedArticles[id]) {
				pinnedArticles[id] = article;
			}
		}
	}

	const synced: SyncedFeedData = {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings,
		folders: obj.folders && typeof obj.folders === 'object' ? { ...obj.folders } : {},
		feeds,
		pinnedArticles,
		articleStates,
		lastSyncedAt: typeof obj.lastSyncedAt === 'number' ? obj.lastSyncedAt : undefined,
	};

	return {
		synced,
		legacyArticles,
		legacyFeedMeta,
		wasLegacyV1,
	};
}

export function normalizeLoadedData(raw: unknown): FeedPluginData {
	const { synced, legacyArticles, legacyFeedMeta } = normalizeSyncedData(raw);
	const mergedFeeds: Record<string, FeedSubscription> = {};
	for (const [id, feed] of Object.entries(synced.feeds)) {
		const meta = legacyFeedMeta[id];
		mergedFeeds[id] = meta
			? { ...feed, lastFetchedAt: meta.lastFetchedAt, lastError: meta.lastError }
			: feed;
	}
	return {
		...createDefaultPluginData(),
		schemaVersion: synced.schemaVersion,
		settings: synced.settings,
		folders: synced.folders,
		feeds: mergedFeeds,
		articles: { ...legacyArticles, ...synced.pinnedArticles },
		articleStates: synced.articleStates,
		lastSyncedAt: synced.lastSyncedAt,
	};
}

function mergeSettings(local: FeedSettings, remote: FeedSettings): FeedSettings {
	const localTs = local.updatedAt || 0;
	const remoteTs = remote.updatedAt || 0;
	if (remoteTs > localTs) {
		return { ...DEFAULT_FEED_SETTINGS, ...local, ...remote };
	}
	return { ...DEFAULT_FEED_SETTINGS, ...remote, ...local };
}

function mergeRecordLWW<T extends { updatedAt: number }>(
	local: Record<string, T>,
	remote: Record<string, T>,
	tieBreakPreferRemote = true
): Record<string, T> {
	const merged: Record<string, T> = {};
	const allKeys = new Set([...Object.keys(local), ...Object.keys(remote)]);

	for (const key of allKeys) {
		const a = local[key];
		const b = remote[key];
		if (a && !b) {
			merged[key] = a;
		} else if (!a && b) {
			merged[key] = b;
		} else if (a && b) {
			const aTs = a.updatedAt || 0;
			const bTs = b.updatedAt || 0;
			if (bTs > aTs) {
				merged[key] = b;
			} else if (aTs > bTs) {
				merged[key] = a;
			} else {
				merged[key] = tieBreakPreferRemote ? b : a;
			}
		}
	}
	return merged;
}

function mergeArticleStates(
	local: Record<string, ArticleUserState>,
	remote: Record<string, ArticleUserState>
): Record<string, ArticleUserState> {
	const merged: Record<string, ArticleUserState> = {};
	const allKeys = new Set([...Object.keys(local), ...Object.keys(remote)]);

	for (const key of allKeys) {
		const a = local[key];
		const b = remote[key];
		if (a && !b) {
			merged[key] = { ...a };
		} else if (!a && b) {
			merged[key] = { ...b };
		} else if (a && b) {
			const useRemoteRead = (b.readUpdatedAt || 0) > (a.readUpdatedAt || 0);
			const useRemoteStar = (b.starredUpdatedAt || 0) > (a.starredUpdatedAt || 0);
			const useRemoteSaved = (b.savedUpdatedAt || 0) > (a.savedUpdatedAt || 0);

			// Tie-breakers favor preserving true (read/starred/saved) when timestamps are equal
			const read =
				(b.readUpdatedAt || 0) === (a.readUpdatedAt || 0)
					? a.read || b.read
					: useRemoteRead
						? b.read
						: a.read;
			const starred =
				(b.starredUpdatedAt || 0) === (a.starredUpdatedAt || 0)
					? a.starred || b.starred
					: useRemoteStar
						? b.starred
						: a.starred;
			const savedNotePath =
				(b.savedUpdatedAt || 0) === (a.savedUpdatedAt || 0)
					? a.savedNotePath || b.savedNotePath
					: useRemoteSaved
						? b.savedNotePath
						: a.savedNotePath;

			merged[key] = {
				read,
				readUpdatedAt: Math.max(a.readUpdatedAt || 0, b.readUpdatedAt || 0),
				starred,
				starredUpdatedAt: Math.max(a.starredUpdatedAt || 0, b.starredUpdatedAt || 0),
				savedNotePath,
				savedUpdatedAt: Math.max(a.savedUpdatedAt || 0, b.savedUpdatedAt || 0),
			};
		}
	}

	return merged;
}

/**
 * Conflict-safe merge of compact synced data.json payloads between local and remote devices.
 */
export function mergeSyncedData(
	local: SyncedFeedData,
	remote: SyncedFeedData,
	now = Date.now(),
	knownLocalArticleIds?: Set<string>
): SyncedFeedData {
	const merged: SyncedFeedData = {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings: mergeSettings(local.settings, remote.settings),
		folders: mergeRecordLWW<FeedFolder>(local.folders, remote.folders),
		feeds: mergeRecordLWW<FeedSubscription>(local.feeds, remote.feeds),
		pinnedArticles: mergeRecordLWW<FeedArticle>(local.pinnedArticles, remote.pinnedArticles),
		articleStates: mergeArticleStates(local.articleStates, remote.articleStates),
		lastSyncedAt: now,
	};

	return pruneSyncedData(merged, now, knownLocalArticleIds);
}

/**
 * Keeps data.json ultra-compact for Obsidian Sync:
 * - Only keeps starred/saved articles in pinnedArticles
 * - Strips per-device lastFetchedAt / lastError fields from synced feeds
 * - Cleans expired tombstones (>30 days) and orphaned old articleStates (>90 days)
 */
export function pruneSyncedData(
	data: SyncedFeedData,
	now = Date.now(),
	knownLocalArticleIds?: Set<string>
): SyncedFeedData {
	// 1. Prune expired folder tombstones
	const folders: Record<string, FeedFolder> = {};
	for (const [id, folder] of Object.entries(data.folders)) {
		if (folder.deletedAt && now - folder.deletedAt > TOMBSTONE_TTL_MS) {
			continue;
		}
		folders[id] = folder;
	}

	// 2. Prune expired feed tombstones, fix dangling folderIds, strip per-device fetch meta
	const feeds: Record<string, FeedSubscription> = {};
	for (const [id, feed] of Object.entries(data.feeds)) {
		if (feed.deletedAt && now - feed.deletedAt > TOMBSTONE_TTL_MS) {
			continue;
		}
		const clean = stripLocalFeedFields(feed);
		if (!clean.deletedAt) {
			const folder = clean.folderId ? folders[clean.folderId] : undefined;
			if (clean.folderId && (!folder || folder.deletedAt)) {
				feeds[id] = { ...clean, folderId: null };
			} else {
				feeds[id] = clean;
			}
		} else {
			feeds[id] = clean;
		}
	}

	// 3. Retain ONLY starred or saved articles in pinnedArticles
	const pinnedArticles: Record<string, FeedArticle> = {};
	for (const [id, article] of Object.entries(data.pinnedArticles)) {
		if (isArticlePinned(data.articleStates[id])) {
			pinnedArticles[id] = article;
		}
	}

	// 4. Prune orphaned old articleStates (>90 days without a pinned/local article)
	const keptStates: Record<string, ArticleUserState> = {};
	for (const [id, state] of Object.entries(data.articleStates)) {
		if (isArticlePinned(state) || knownLocalArticleIds?.has(id)) {
			keptStates[id] = state;
			continue;
		}
		const latestTouch = Math.max(
			state.readUpdatedAt || 0,
			state.starredUpdatedAt || 0,
			state.savedUpdatedAt || 0
		);
		if (now - latestTouch <= ORPHAN_STATE_TTL_MS) {
			keptStates[id] = state;
		}
	}

	return {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings: data.settings,
		folders,
		feeds,
		pinnedArticles,
		articleStates: keptStates,
		lastSyncedAt: data.lastSyncedAt,
	};
}

/**
 * Caps cached articles per feed in local IndexedDB (always preserving starred/saved articles).
 */
export function pruneLocalArticles(
	localArticles: Record<string, FeedArticle>,
	feeds: Record<string, FeedSubscription>,
	articleStates: Record<string, ArticleUserState>,
	maxArticlesPerFeed: number
): { kept: Record<string, FeedArticle>; removedIds: string[] } {
	const maxPerFeed = Math.max(5, maxArticlesPerFeed || 50);
	const activeFeedIds = new Set(
		Object.values(feeds)
			.filter((f) => !f.deletedAt)
			.map((f) => f.id)
	);

	const byFeed = new Map<string, FeedArticle[]>();
	const kept: Record<string, FeedArticle> = {};
	const removedIds: string[] = [];

	for (const article of Object.values(localArticles)) {
		const pinned = isArticlePinned(articleStates[article.id]);
		if (!activeFeedIds.has(article.feedId)) {
			if (pinned) {
				kept[article.id] = article;
			} else {
				removedIds.push(article.id);
			}
			continue;
		}
		const list = byFeed.get(article.feedId) || [];
		list.push(article);
		byFeed.set(article.feedId, list);
	}

	for (const list of byFeed.values()) {
		list.sort((a, b) => (b.publishedAt || b.fetchedAt) - (a.publishedAt || a.fetchedAt));
		let regularCount = 0;
		for (const article of list) {
			const pinned = isArticlePinned(articleStates[article.id]);
			if (pinned) {
				kept[article.id] = article;
			} else if (regularCount < maxPerFeed) {
				kept[article.id] = article;
				regularCount++;
			} else {
				removedIds.push(article.id);
			}
		}
	}

	return { kept, removedIds };
}

/**
 * Full-view merge helper (useful for combining full FeedPluginData snapshots in tests).
 */
export function mergeFeedData(
	local: FeedPluginData,
	remote: FeedPluginData,
	now = Date.now()
): FeedPluginData {
	const localSynced: SyncedFeedData = {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings: local.settings,
		folders: local.folders,
		feeds: local.feeds,
		pinnedArticles: local.articles,
		articleStates: local.articleStates,
		lastSyncedAt: local.lastSyncedAt,
	};
	const remoteSynced: SyncedFeedData = {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings: remote.settings,
		folders: remote.folders,
		feeds: remote.feeds,
		pinnedArticles: remote.articles,
		articleStates: remote.articleStates,
		lastSyncedAt: remote.lastSyncedAt,
	};

	const mergedSynced = mergeSyncedData(localSynced, remoteSynced, now);
	const mergedArticles = mergeRecordLWW<FeedArticle>(local.articles, remote.articles);
	const { kept } = pruneLocalArticles(
		mergedArticles,
		mergedSynced.feeds,
		mergedSynced.articleStates,
		mergedSynced.settings.maxArticlesPerFeed
	);

	return {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings: mergedSynced.settings,
		folders: mergedSynced.folders,
		feeds: mergedSynced.feeds,
		articles: { ...kept, ...mergedSynced.pinnedArticles },
		articleStates: mergedSynced.articleStates,
		lastSyncedAt: mergedSynced.lastSyncedAt,
	};
}

export function pruneFeedData(data: FeedPluginData, now = Date.now()): FeedPluginData {
	const synced = pruneSyncedData(
		{
			schemaVersion: CURRENT_SCHEMA_VERSION,
			settings: data.settings,
			folders: data.folders,
			feeds: data.feeds,
			pinnedArticles: data.articles,
			articleStates: data.articleStates,
			lastSyncedAt: data.lastSyncedAt,
		},
		now,
		new Set(Object.keys(data.articles))
	);
	const { kept } = pruneLocalArticles(
		data.articles,
		synced.feeds,
		synced.articleStates,
		synced.settings.maxArticlesPerFeed
	);
	return {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings: synced.settings,
		folders: synced.folders,
		feeds: synced.feeds,
		articles: { ...kept, ...synced.pinnedArticles },
		articleStates: synced.articleStates,
		lastSyncedAt: synced.lastSyncedAt,
	};
}

export function getActiveFolders(data: FeedPluginData | SyncedFeedData): FeedFolder[] {
	return Object.values(data.folders)
		.filter((f) => !f.deletedAt)
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function getActiveFeeds(data: FeedPluginData | SyncedFeedData): FeedSubscription[] {
	return Object.values(data.feeds)
		.filter((f) => !f.deletedAt)
		.sort((a, b) => a.title.localeCompare(b.title));
}
