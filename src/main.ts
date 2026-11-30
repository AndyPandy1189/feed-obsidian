import { Notice, Plugin, TFile } from 'obsidian';
import { FeedView, VIEW_TYPE_FEED } from './FeedView';
import { fetchAndParseFeed } from './services/feedFetcher';
import { generateOpml, parseOpml } from './services/opml';
import { FeedSettingTab } from './settings/FeedSettingTab';
import { createArticleCache } from './store/ArticleCache';
import { FeedStore } from './store/FeedStore';
import { getActiveFeeds, getActiveFolders, makeFeedId, makeFolderId, normalizeFeedUrl } from './store/merge';
import { FeedSubscription } from './types';

export default class FeedPlugin extends Plugin {
	store: FeedStore;
	private refreshIntervalId: number | null = null;
	private startupTimeoutId: number | null = null;
	private isRefreshingAll = false;

	async onload(): Promise<void> {
		const vaultScopeId =
			(this.app as { appId?: string }).appId || this.app.vault.getName() || 'default';
		const articleCache = createArticleCache(vaultScopeId);

		this.store = new FeedStore(
			{
				loadData: () => this.loadData(),
				saveData: (data) => this.saveData(data),
			},
			articleCache
		);

		await this.store.load();

		this.registerView(VIEW_TYPE_FEED, (leaf) => new FeedView(leaf, this));

		this.addRibbonIcon('rss', 'Feed', () => {
			void this.activateView();
		});

		this.addCommand({
			id: 'open-feed-view',
			name: 'Open Feed',
			callback: () => {
				void this.activateView();
			},
		});

		this.addCommand({
			id: 'refresh-all-feeds',
			name: 'Refresh all RSS feeds',
			callback: () => {
				void this.refreshAllFeeds(true);
			},
		});

		this.addSettingTab(new FeedSettingTab(this.app, this));

		// Keep saved-article state in sync when vault files are deleted, renamed, or created
		this.registerEvent(
			this.app.vault.on('delete', (file) => {
				void this.store.handleVaultFileDeleted(file.path);
			})
		);
		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				void this.store.handleVaultFileRenamed(oldPath, file.path);
			})
		);
		this.registerEvent(
			this.app.vault.on('create', (file) => {
				this.store.notifyVaultChangeForSavedPath(file.path);
			})
		);

		this.app.workspace.onLayoutReady(() => {
			void this.store.reconcileSavedNotes(
				(notePath) => this.app.vault.getAbstractFileByPath(notePath) instanceof TFile
			);
		});

		this.setupAutoRefreshTimer();

		// Delay slightly so Obsidian Sync can finish initial data.json pull before fetching
		this.startupTimeoutId = window.setTimeout(() => {
			if (this.store.getSettings().refreshOnStartup) {
				const activeFeeds = getActiveFeeds(this.store.getData());
				if (activeFeeds.length > 0) {
					void this.refreshAllFeeds(false);
				}
			} else {
				const uncachedIds = this.store.getUncachedActiveFeedIds();
				if (uncachedIds.length > 0) {
					void this.refreshFeedsByIds(uncachedIds, false);
				}
			}
		}, 4000);
	}

	onunload(): void {
		if (this.refreshIntervalId !== null) {
			window.clearInterval(this.refreshIntervalId);
			this.refreshIntervalId = null;
		}
		if (this.startupTimeoutId !== null) {
			window.clearTimeout(this.startupTimeoutId);
			this.startupTimeoutId = null;
		}
		this.store?.close();
	}

	/**
	 * Official Obsidian lifecycle hook invoked whenever data.json changes externally
	 * (e.g. via Obsidian Sync from another desktop or mobile device).
	 */
	async onExternalSettingsChange(): Promise<void> {
		const { reloaded, newFeedIds } = await this.store.handleExternalChange();
		if (reloaded) {
			this.setupAutoRefreshTimer();
			if (newFeedIds.length > 0) {
				void this.refreshFeedsByIds(newFeedIds, false);
			}
		}
	}

	setupAutoRefreshTimer(): void {
		if (this.refreshIntervalId !== null) {
			window.clearInterval(this.refreshIntervalId);
			this.refreshIntervalId = null;
		}

		const mins = this.store.getSettings().refreshIntervalMinutes;
		if (mins > 0) {
			const ms = mins * 60 * 1000;
			this.refreshIntervalId = window.setInterval(() => {
				void this.refreshAllFeeds(false);
			}, ms);
			this.registerInterval(this.refreshIntervalId);
		}
	}

	async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_FEED)[0];

		if (!leaf) {
			const leafObj = workspace.getLeaf(true);
			await leafObj.setViewState({ type: VIEW_TYPE_FEED, active: true });
			leaf = leafObj;
		}

		workspace.setActiveLeaf(leaf, { focus: true });
	}

	async subscribeFeed(params: {
		url: string;
		customTitle?: string;
		folderId: string | null;
	}): Promise<{ feed: FeedSubscription; addedArticles: number }> {
		const { resolvedUrl, feed: parsed } = await fetchAndParseFeed(params.url, true);
		const title = params.customTitle?.trim() || parsed.title || resolvedUrl;

		const sub = await this.store.upsertFeed({
			url: resolvedUrl,
			title,
			folderId: params.folderId,
			siteUrl: parsed.siteUrl,
			faviconUrl: parsed.faviconUrl,
			description: parsed.description,
		});

		const { added } = await this.store.ingestParsedFeed(sub.id, parsed);
		return { feed: sub, addedArticles: added };
	}

	async refreshSingleFeed(feedId: string, showNotice = false): Promise<{ added: number; error?: string }> {
		const feed = this.store.getData().feeds[feedId];
		if (!feed || feed.deletedAt) {
			return { added: 0 };
		}

		try {
			const { feed: parsed } = await fetchAndParseFeed(feed.url, false);
			const { added } = await this.store.ingestParsedFeed(feed.id, parsed);
			if (showNotice) {
				new Notice(`Refreshed "${feed.title}" (${added} new).`);
			}
			return { added };
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			await this.store.recordFeedError(feed.id, message);
			if (showNotice) {
				new Notice(`Failed to refresh "${feed.title}": ${message}`);
			}
			return { added: 0, error: message };
		}
	}

	async refreshFeedsByIds(
		feedIds: string[],
		showNotices = false
	): Promise<{ refreshed: number; failed: number; added: number }> {
		if (feedIds.length === 0) return { refreshed: 0, failed: 0, added: 0 };

		let refreshed = 0;
		let failed = 0;
		let addedTotal = 0;

		const concurrency = 4;
		let index = 0;

		const worker = async () => {
			while (index < feedIds.length) {
				const id = feedIds[index++];
				const result = await this.refreshSingleFeed(id, false);
				if (result.error) {
					failed++;
				} else {
					refreshed++;
					addedTotal += result.added;
				}
			}
		};

		const workers = Array.from({ length: Math.min(concurrency, feedIds.length) }, () => worker());
		await Promise.all(workers);

		if (showNotices) {
			new Notice(
				`Refresh complete: ${addedTotal} new article${addedTotal === 1 ? '' : 's'} across ${refreshed} feed${refreshed === 1 ? '' : 's'}${failed > 0 ? ` (${failed} failed)` : ''}.`
			);
		}

		return { refreshed, failed, added: addedTotal };
	}

	async refreshAllFeeds(showNotices = true): Promise<{ refreshed: number; failed: number; added: number }> {
		if (this.isRefreshingAll) {
			return { refreshed: 0, failed: 0, added: 0 };
		}
		const activeFeeds = getActiveFeeds(this.store.getData());
		if (activeFeeds.length === 0) {
			if (showNotices) {
				new Notice('No RSS feeds subscribed yet.');
			}
			return { refreshed: 0, failed: 0, added: 0 };
		}

		this.isRefreshingAll = true;
		if (showNotices) {
			new Notice(`Refreshing ${activeFeeds.length} feed${activeFeeds.length === 1 ? '' : 's'}...`);
		}

		try {
			return await this.refreshFeedsByIds(
				activeFeeds.map((f) => f.id),
				showNotices
			);
		} finally {
			this.isRefreshingAll = false;
		}
	}

	async importOpmlXml(opmlXml: string): Promise<{ imported: number; foldersCreated: number }> {
		const entries = parseOpml(opmlXml);
		if (entries.length === 0) {
			throw new Error('No RSS feeds found in the OPML file.');
		}

		let foldersCreated = 0;
		let imported = 0;

		await this.store.mutate((draft, now) => {
			const folderIdByName = new Map<string, string>();
			for (const folder of Object.values(draft.folders)) {
				if (!folder.deletedAt) {
					folderIdByName.set(folder.name.toLowerCase(), folder.id);
				}
			}

			for (const entry of entries) {
				let folderId: string | null = null;
				if (entry.folderName) {
					const key = entry.folderName.toLowerCase();
					const existingId = folderIdByName.get(key);
					if (existingId) {
						folderId = existingId;
					} else {
						const newId = makeFolderId(entry.folderName);
						draft.folders[newId] = {
							id: newId,
							name: entry.folderName,
							collapsed: false,
							createdAt: draft.folders[newId]?.createdAt ?? now,
							updatedAt: now,
							deletedAt: undefined,
						};
						folderIdByName.set(key, newId);
						folderId = newId;
						foldersCreated++;
					}
				}

				const normalizedUrl = normalizeFeedUrl(entry.url);
				const feedId = makeFeedId(normalizedUrl);
				const existing = draft.feeds[feedId];

				draft.feeds[feedId] = {
					id: feedId,
					url: normalizedUrl,
					title: entry.title || existing?.title || normalizedUrl,
					siteUrl: entry.siteUrl || existing?.siteUrl,
					folderId,
					faviconUrl: existing?.faviconUrl,
					description: existing?.description,
					lastFetchedAt: existing?.lastFetchedAt,
					lastError: undefined,
					createdAt: existing?.createdAt ?? now,
					updatedAt: now,
					deletedAt: undefined,
				};
				imported++;
			}
		});

		new Notice(`Imported ${imported} feed${imported === 1 ? '' : 's'} from OPML.`);
		void this.refreshAllFeeds(false);
		return { imported, foldersCreated };
	}

	exportOpmlFile(): void {
		const data = this.store.getData();
		const xml = generateOpml(getActiveFolders(data), getActiveFeeds(data));
		const blob = new Blob([xml], { type: 'text/xml;charset=utf-8' });
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = `obsidian-feed-subscriptions-${new Date().toISOString().split('T')[0]}.opml`;
		document.body.appendChild(a);
		a.click();
		a.remove();
		URL.revokeObjectURL(url);
		new Notice('Exported OPML subscriptions.');
	}
}

export async function openFileRight(plugin: FeedPlugin, file: TFile): Promise<void> {
	const { workspace } = plugin.app;
	const currentLeaf = workspace.getMostRecentLeaf();
	const markdownLeaves = workspace.getLeavesOfType('markdown');
	const otherLeaf = markdownLeaves.find((l) => l !== currentLeaf);
	let newLeaf;
	if (otherLeaf) {
		workspace.setActiveLeaf(otherLeaf, { focus: true });
		newLeaf = workspace.getLeaf('tab');
	} else {
		newLeaf = workspace.getLeaf('split', 'vertical');
	}
	await newLeaf.openFile(file);
}
