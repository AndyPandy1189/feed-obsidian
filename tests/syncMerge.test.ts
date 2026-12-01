import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultPluginData, createDefaultSyncedData, SyncedFeedData } from '../src/types.ts';
import {
	makeArticleId,
	makeFeedId,
	makeFolderId,
	mergeFeedData,
	pruneFeedData,
} from '../src/store/merge.ts';
import { MemoryArticleCache } from '../src/store/ArticleCache.ts';
import { FeedStore } from '../src/store/FeedStore.ts';

test('mergeFeedData keeps concurrent subscriptions added on two different devices', () => {
	const now = 1_700_000_000_000;
	const deviceA = createDefaultPluginData();
	const deviceB = createDefaultPluginData();

	const feed1Id = makeFeedId('https://example.com/rss.xml');
	const feed2Id = makeFeedId('https://blog.test/atom.xml');

	deviceA.feeds[feed1Id] = {
		id: feed1Id,
		url: 'https://example.com/rss.xml',
		title: 'Example RSS',
		folderId: null,
		createdAt: now,
		updatedAt: now,
	};

	deviceB.feeds[feed2Id] = {
		id: feed2Id,
		url: 'https://blog.test/atom.xml',
		title: 'Blog Atom',
		folderId: null,
		createdAt: now + 500,
		updatedAt: now + 500,
	};

	const merged = mergeFeedData(deviceA, deviceB, now + 1000);
	assert.ok(merged.feeds[feed1Id]);
	assert.ok(merged.feeds[feed2Id]);
	assert.equal(merged.feeds[feed1Id].deletedAt, undefined);
	assert.equal(merged.feeds[feed2Id].deletedAt, undefined);
});

test('mergeFeedData respects deletion tombstones and allows re-subscribing later', () => {
	const t1 = 1_700_000_000_000;
	const t2 = t1 + 10_000;
	const t3 = t2 + 10_000;
	const feedId = makeFeedId('https://news.example/feed');

	const staleDevice = createDefaultPluginData();
	staleDevice.feeds[feedId] = {
		id: feedId,
		url: 'https://news.example/feed',
		title: 'News',
		folderId: null,
		createdAt: t1,
		updatedAt: t1,
	};

	const deletedDevice = createDefaultPluginData();
	deletedDevice.feeds[feedId] = {
		id: feedId,
		url: 'https://news.example/feed',
		title: 'News',
		folderId: null,
		createdAt: t1,
		updatedAt: t2,
		deletedAt: t2,
	};

	const mergedAfterDelete = mergeFeedData(staleDevice, deletedDevice, t2 + 1000);
	assert.equal(mergedAfterDelete.feeds[feedId]?.deletedAt, t2);

	const resubscribedDevice = createDefaultPluginData();
	resubscribedDevice.feeds[feedId] = {
		id: feedId,
		url: 'https://news.example/feed',
		title: 'News',
		folderId: null,
		createdAt: t1,
		updatedAt: t3,
		deletedAt: undefined,
	};

	const mergedAfterResub = mergeFeedData(mergedAfterDelete, resubscribedDevice, t3 + 1000);
	assert.equal(mergedAfterResub.feeds[feedId]?.deletedAt, undefined);
});

test('mergeFeedData merges per-field read and starred states without clobbering', () => {
	const t1 = 1_700_000_000_000;
	const feedId = makeFeedId('https://example.com/feed');
	const artId = makeArticleId(feedId, 'guid-1', 'https://example.com/1', 'Post 1');

	const phone = createDefaultPluginData();
	phone.feeds[feedId] = { id: feedId, url: 'https://example.com/feed', title: 'Ex', folderId: null, createdAt: t1, updatedAt: t1 };
	phone.articles[artId] = {
		id: artId, feedId, title: 'Post 1', link: 'https://example.com/1',
		publishedAt: t1, fetchedAt: t1, summary: 'Hi', contentHtml: '<p>Hi</p>', updatedAt: t1,
	};
	phone.articleStates[artId] = {
		read: true,
		readUpdatedAt: t1 + 5000,
		starred: false,
		starredUpdatedAt: t1,
		savedUpdatedAt: 0,
	};

	const laptop = createDefaultPluginData();
	laptop.feeds[feedId] = { ...phone.feeds[feedId] };
	laptop.articles[artId] = { ...phone.articles[artId] };
	laptop.articleStates[artId] = {
		read: false,
		readUpdatedAt: t1,
		starred: true,
		starredUpdatedAt: t1 + 3000,
		savedNotePath: 'Feed/Saved/Post 1.md',
		savedUpdatedAt: t1 + 4000,
	};

	const merged = mergeFeedData(phone, laptop, t1 + 6000);
	assert.equal(merged.articleStates[artId].read, true);
	assert.equal(merged.articleStates[artId].starred, true);
	assert.equal(merged.articleStates[artId].savedNotePath, 'Feed/Saved/Post 1.md');
});

test('pruneFeedData caps unstarred articles per feed while keeping starred articles pinned', () => {
	const now = 1_700_000_000_000;
	const data = createDefaultPluginData();
	data.settings.maxArticlesPerFeed = 5;

	const feedId = makeFeedId('https://example.com/rss');
	data.feeds[feedId] = { id: feedId, url: 'https://example.com/rss', title: 'Ex', folderId: null, createdAt: now, updatedAt: now };

	for (let i = 0; i < 10; i++) {
		const id = makeArticleId(feedId, `g-${i}`);
		data.articles[id] = {
			id,
			feedId,
			guid: `g-${i}`,
			title: `Article ${i}`,
			link: `https://example.com/${i}`,
			publishedAt: now + i * 1000,
			fetchedAt: now,
			summary: '',
			contentHtml: '',
			updatedAt: now,
		};
		if (i === 0) {
			// Oldest article is starred -> must NOT be pruned
			data.articleStates[id] = {
				read: true,
				readUpdatedAt: now,
				starred: true,
				starredUpdatedAt: now,
				savedUpdatedAt: 0,
			};
		}
	}

	const pruned = pruneFeedData(data, now + 20_000);
	const oldestId = makeArticleId(feedId, 'g-0');
	const newestId = makeArticleId(feedId, 'g-9');
	assert.equal(Object.keys(pruned.articles).length, 6); // 5 newest + 1 pinned starred
	assert.ok(pruned.articles[oldestId]);
	assert.ok(pruned.articles[newestId]);
});

test('FeedStore handles external Obsidian Sync data.json reloads and detects new uncached feeds', async () => {
	let disk: SyncedFeedData = createDefaultSyncedData();
	const cache = new MemoryArticleCache();
	const store = new FeedStore(
		{
			loadData: async () => structuredClone(disk),
			saveData: async (next) => {
				disk = structuredClone(next);
			},
		},
		cache
	);

	await store.load();
	const folder = await store.createFolder('Tech');
	assert.equal(folder.id, makeFolderId('Tech'));

	// Simulate Obsidian Sync updating data.json from another device
	const remoteFeedId = makeFeedId('https://remote.dev/rss.xml');
	disk.feeds[remoteFeedId] = {
		id: remoteFeedId,
		url: 'https://remote.dev/rss.xml',
		title: 'Remote Dev Blog',
		folderId: folder.id,
		createdAt: Date.now() + 100,
		updatedAt: Date.now() + 100,
	};

	let notified = false;
	const unsub = store.subscribe(() => {
		notified = true;
	});

	const { reloaded, newFeedIds } = await store.handleExternalChange();
	unsub();

	assert.equal(reloaded, true);
	assert.equal(notified, true);
	assert.deepEqual(newFeedIds, [remoteFeedId]);
	assert.equal(store.getData().feeds[remoteFeedId]?.title, 'Remote Dev Blog');
	assert.equal(store.getData().folders[folder.id]?.name, 'Tech');
});

test('FeedStore clears savedNotePath when saved note or parent folder is deleted, and updates on rename', async () => {
	let disk: SyncedFeedData = createDefaultSyncedData();
	const store = new FeedStore({
		loadData: async () => structuredClone(disk),
		saveData: async (next) => {
			disk = structuredClone(next);
		},
	});

	await store.load();
	await store.setArticleSavedNotePath('art_1', 'Feed/Saved/Article One.md');
	await store.setArticleSavedNotePath('art_2', 'Feed/Saved/Article Two.md');

	// Rename file -> savedNotePath follows
	const renamed = await store.handleVaultFileRenamed(
		'Feed/Saved/Article One.md',
		'Feed/Archive/Article One Renamed.md'
	);
	assert.equal(renamed, true);
	assert.equal(
		store.getArticleState('art_1').savedNotePath,
		'Feed/Archive/Article One Renamed.md'
	);

	// Delete unrelated file -> no change
	const unrelated = await store.handleVaultFileDeleted('Other/Note.md');
	assert.equal(unrelated, false);

	// Delete renamed file -> clears savedNotePath on art_1
	const deletedOne = await store.handleVaultFileDeleted('Feed/Archive/Article One Renamed.md');
	assert.equal(deletedOne, true);
	assert.equal(store.getArticleState('art_1').savedNotePath, undefined);
	assert.equal(store.getArticleState('art_2').savedNotePath, 'Feed/Saved/Article Two.md');

	// Delete parent folder -> clears savedNotePath on art_2
	const deletedFolder = await store.handleVaultFileDeleted('Feed/Saved');
	assert.equal(deletedFolder, true);
	assert.equal(store.getArticleState('art_2').savedNotePath, undefined);
});

test('FeedStore reconcileSavedNotes clears stale missing paths while respecting sync grace period', async () => {
	const baseTime = 1_700_000_000_000;
	let disk: SyncedFeedData = createDefaultSyncedData();
	disk.articleStates['art_stale'] = {
		read: true,
		readUpdatedAt: baseTime,
		starred: false,
		starredUpdatedAt: 0,
		savedNotePath: 'Feed/Saved/Deleted Offline.md',
		savedUpdatedAt: baseTime - 120_000,
	};
	disk.articleStates['art_recent'] = {
		read: true,
		readUpdatedAt: baseTime,
		starred: false,
		starredUpdatedAt: 0,
		savedNotePath: 'Feed/Saved/Just Synced.md',
		savedUpdatedAt: baseTime - 5_000,
	};

	const store = new FeedStore({
		loadData: async () => structuredClone(disk),
		saveData: async (next) => {
			disk = structuredClone(next);
		},
	});
	await store.load();

	const cleared = await store.reconcileSavedNotes(() => false, 60_000, baseTime);
	assert.equal(cleared, 1);
	assert.equal(store.getArticleState('art_stale').savedNotePath, undefined);
	assert.equal(store.getArticleState('art_recent').savedNotePath, 'Feed/Saved/Just Synced.md');
});

test('Hybrid storage migrates legacy v1 data.json into local cache and keeps data.json slim', async () => {
	const now = 1_700_000_000_000;
	const feedId = makeFeedId('https://legacy.example/rss');
	const regularId = makeArticleId(feedId, 'reg-1');
	const starredId = makeArticleId(feedId, 'star-1');

	// Simulate legacy v1 data.json with inline articles & lastFetchedAt
	let disk: unknown = {
		schemaVersion: 1,
		settings: createDefaultSyncedData().settings,
		folders: {},
		feeds: {
			[feedId]: {
				id: feedId,
				url: 'https://legacy.example/rss',
				title: 'Legacy Feed',
				folderId: null,
				lastFetchedAt: now - 5000,
				createdAt: now - 10_000,
				updatedAt: now - 5000,
			},
		},
		articles: {
			[regularId]: {
				id: regularId,
				feedId,
				guid: 'reg-1',
				title: 'Regular Post',
				link: 'https://legacy.example/reg',
				publishedAt: now - 2000,
				fetchedAt: now - 2000,
				summary: 'Regular',
				contentHtml: '<p>Regular body</p>',
				updatedAt: now - 2000,
			},
			[starredId]: {
				id: starredId,
				feedId,
				guid: 'star-1',
				title: 'Starred Post',
				link: 'https://legacy.example/star',
				publishedAt: now - 3000,
				fetchedAt: now - 3000,
				summary: 'Starred',
				contentHtml: '<p>Starred body</p>',
				updatedAt: now - 3000,
			},
		},
		articleStates: {
			[starredId]: {
				read: true,
				readUpdatedAt: now,
				starred: true,
				starredUpdatedAt: now,
				savedUpdatedAt: 0,
			},
		},
	};

	const cache = new MemoryArticleCache();
	const store = new FeedStore(
		{
			loadData: async () => structuredClone(disk),
			saveData: async (next) => {
				disk = structuredClone(next);
			},
		},
		cache
	);

	await store.load();

	// Unified snapshot still exposes BOTH articles and migrated lastFetchedAt
	assert.ok(store.getData().articles[regularId]);
	assert.ok(store.getData().articles[starredId]);
	assert.equal(store.getData().feeds[feedId]?.lastFetchedAt, now - 5000);

	// Synced data.json is now slim v3: no inline articles, only starred pinnedArticle, no lastFetchedAt
	const savedSynced = disk as SyncedFeedData;
	assert.equal(savedSynced.schemaVersion, 3);
	assert.equal(savedSynced.settings.markReadOnOpen, false);
	assert.equal(savedSynced.articles, undefined);
	assert.equal(savedSynced.pinnedArticles[regularId], undefined);
	assert.ok(savedSynced.pinnedArticles[starredId]);
	assert.equal(savedSynced.feeds[feedId]?.lastFetchedAt, undefined);

	// Local cache persisted both migrated articles
	const cached = await cache.loadAll();
	assert.ok(cached.articles[regularId]);
	assert.equal(cached.feedMeta[feedId]?.lastFetchedAt, now - 5000);
});

test('Hybrid ingest keeps regular articles in local cache and promotes starred articles to data.json', async () => {
	let saveCount = 0;
	let disk: SyncedFeedData = createDefaultSyncedData();
	const cache = new MemoryArticleCache();
	const store = new FeedStore(
		{
			loadData: async () => structuredClone(disk),
			saveData: async (next) => {
				saveCount++;
				disk = structuredClone(next);
			},
		},
		cache
	);

	await store.load();
	const feed = await store.upsertFeed({
		url: 'https://hybrid.example/rss',
		title: 'Hybrid Feed',
		folderId: null,
		siteUrl: 'https://hybrid.example',
		faviconUrl: 'https://hybrid.example/fav.ico',
		description: 'Desc',
	});

	const savesBeforeIngest = saveCount;
	await store.ingestParsedFeed(feed.id, {
		title: 'Hybrid Feed',
		siteUrl: 'https://hybrid.example',
		faviconUrl: 'https://hybrid.example/fav.ico',
		description: 'Desc',
		items: [
			{
				guid: 'item-1',
				title: 'Cached Only Article',
				link: 'https://hybrid.example/1',
				publishedAt: Date.now(),
				summary: 'Summary',
				contentHtml: '<p>Full HTML stored in IndexedDB</p>',
			},
		],
	});

	// Routine refresh with unchanged feed metadata causes ZERO data.json writes!
	assert.equal(saveCount, savesBeforeIngest);
	const artId = makeArticleId(feed.id, 'item-1', 'https://hybrid.example/1', 'Cached Only Article');
	assert.ok(store.getData().articles[artId]);
	assert.equal(disk.pinnedArticles[artId], undefined);

	// Starring promotes article into synced pinnedArticles in data.json
	await store.toggleArticleStarred(artId);
	assert.ok(disk.pinnedArticles[artId]);

	// Unstarring removes it from data.json pinnedArticles while keeping it in local cache
	await store.toggleArticleStarred(artId);
	assert.equal(disk.pinnedArticles[artId], undefined);
	assert.ok(store.getData().articles[artId]);
});

test('Schema v2 to v3 migration switches markReadOnOpen to false while preserving explicit v3 opt-in', async () => {
	let v2Disk: unknown = {
		schemaVersion: 2,
		settings: { ...createDefaultSyncedData().settings, markReadOnOpen: true },
		folders: {},
		feeds: {},
		pinnedArticles: {},
		articleStates: {},
	};

	const store = new FeedStore({
		loadData: async () => structuredClone(v2Disk),
		saveData: async (next) => {
			v2Disk = structuredClone(next);
		},
	});

	await store.load();
	assert.equal(store.getSettings().markReadOnOpen, false);

	// User can still explicitly opt back in on schema v3
	await store.updateSettings({ markReadOnOpen: true });
	assert.equal(store.getSettings().markReadOnOpen, true);

	const storeReloaded = new FeedStore({
		loadData: async () => structuredClone(v2Disk),
		saveData: async (next) => {
			v2Disk = structuredClone(next);
		},
	});
	await storeReloaded.load();
	assert.equal(storeReloaded.getSettings().markReadOnOpen, true);
});

