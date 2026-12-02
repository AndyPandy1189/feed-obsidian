export type ViewMode = 'cards' | 'list';
export type SmartFilter = 'all' | 'unread' | 'read' | 'starred' | 'saved';
export type SortMode = 'newest' | 'oldest' | 'title';

export interface FeedSettings {
	refreshIntervalMinutes: number;
	refreshOnStartup: boolean;
	maxArticlesPerFeed: number;
	maxContentLength: number;
	markReadOnOpen: boolean;
	defaultViewMode: ViewMode;
	savedArticlesFolder: string;
	openSavedNote: boolean;
	savedArticleTemplate: string;
	enableAiVoices: boolean;
	geminiApiKey: string;
	geminiTtsModel: string;
	geminiBriskPace: boolean;
	updatedAt: number;
}

export interface FeedFolder {
	id: string;
	name: string;
	collapsed?: boolean;
	createdAt: number;
	updatedAt: number;
	deletedAt?: number;
}

export interface FeedSubscription {
	id: string;
	url: string;
	siteUrl?: string;
	title: string;
	folderId: string | null;
	faviconUrl?: string;
	description?: string;
	lastFetchedAt?: number;
	lastError?: string;
	createdAt: number;
	updatedAt: number;
	deletedAt?: number;
}

export interface FeedArticle {
	id: string;
	feedId: string;
	guid?: string;
	title: string;
	link: string;
	author?: string;
	publishedAt: number;
	fetchedAt: number;
	summary: string;
	contentHtml: string;
	imageUrl?: string;
	categories?: string[];
	updatedAt: number;
}

export interface ArticleUserState {
	read: boolean;
	readUpdatedAt: number;
	starred: boolean;
	starredUpdatedAt: number;
	savedNotePath?: string;
	savedUpdatedAt: number;
}

export interface LocalFeedMeta {
	feedId: string;
	lastFetchedAt?: number;
	lastError?: string;
}

/**
 * Compact payload persisted to .obsidian/plugins/feed/data.json and synced via Obsidian Sync.
 * Regular unstarred articles are cached locally per device in IndexedDB so data.json stays tiny.
 */
export interface SyncedFeedData {
	schemaVersion: number;
	settings: FeedSettings;
	folders: Record<string, FeedFolder>;
	feeds: Record<string, FeedSubscription>;
	pinnedArticles: Record<string, FeedArticle>;
	articleStates: Record<string, ArticleUserState>;
	lastSyncedAt?: number;
	/** Legacy v1 field, automatically migrated to IndexedDB on load and removed when saving v2. */
	articles?: Record<string, FeedArticle>;
}

/**
 * Unified in-memory view combining synced data.json state with the device's local IndexedDB cache.
 */
export interface FeedPluginData {
	schemaVersion: number;
	settings: FeedSettings;
	folders: Record<string, FeedFolder>;
	feeds: Record<string, FeedSubscription>;
	articles: Record<string, FeedArticle>;
	articleStates: Record<string, ArticleUserState>;
	lastSyncedAt?: number;
}

export interface ParsedFeedItem {
	guid?: string;
	title: string;
	link: string;
	author?: string;
	publishedAt: number;
	summary: string;
	contentHtml: string;
	imageUrl?: string;
	categories?: string[];
}

export interface ParsedFeed {
	title: string;
	siteUrl?: string;
	description?: string;
	faviconUrl?: string;
	items: ParsedFeedItem[];
}

export interface OpmlFeedEntry {
	title: string;
	url: string;
	siteUrl?: string;
	folderName: string | null;
}

export const CURRENT_SCHEMA_VERSION = 3;

export const DEFAULT_SAVED_ARTICLE_TEMPLATE = `---
title: "{{title}}"
source: "{{feedTitle}}"
author: "{{author}}"
url: "{{link}}"
published: "{{publishedAt}}"
saved: "{{savedAt}}"
folder: "{{folder}}"
tags: [{{tags}}]
---

# {{title}}

> From **{{feedTitle}}** — [Original Article]({{link}})

{{content}}
`;

export const DEFAULT_FEED_SETTINGS: FeedSettings = {
	refreshIntervalMinutes: 60,
	refreshOnStartup: true,
	maxArticlesPerFeed: 50,
	maxContentLength: 80000,
	markReadOnOpen: false,
	defaultViewMode: 'cards',
	savedArticlesFolder: 'Feed/Saved',
	openSavedNote: true,
	savedArticleTemplate: DEFAULT_SAVED_ARTICLE_TEMPLATE,
	enableAiVoices: true,
	geminiApiKey: '',
	geminiTtsModel: 'gemini-2.5-flash-preview-tts',
	geminiBriskPace: true,
	updatedAt: 0,
};

export function createDefaultSyncedData(): SyncedFeedData {
	return {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings: { ...DEFAULT_FEED_SETTINGS },
		folders: {},
		feeds: {},
		pinnedArticles: {},
		articleStates: {},
	};
}

export function createDefaultPluginData(): FeedPluginData {
	return {
		schemaVersion: CURRENT_SCHEMA_VERSION,
		settings: { ...DEFAULT_FEED_SETTINGS },
		folders: {},
		feeds: {},
		articles: {},
		articleStates: {},
	};
}

export function createEmptyArticleState(): ArticleUserState {
	return {
		read: false,
		readUpdatedAt: 0,
		starred: false,
		starredUpdatedAt: 0,
		savedNotePath: undefined,
		savedUpdatedAt: 0,
	};
}
