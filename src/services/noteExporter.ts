import { normalizePath, TFile } from 'obsidian';
import type FeedPlugin from '../main';
import { FeedArticle, FeedSubscription } from '../types';
import { htmlToMarkdown } from './htmlUtils';

function sanitizeFileName(title: string): string {
	return title
		.replace(/:/g, ' -')
		.replace(/[\\/"*?<>|#^\[\]]/g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 110) || 'Untitled Article';
}

function escapeYamlDoubleQuotes(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ').trim();
}

function formatIsoDate(epochMs: number): string {
	try {
		return new Date(epochMs).toISOString().split('T')[0];
	} catch {
		return '';
	}
}

export async function ensureFolderExists(plugin: FeedPlugin, folderPath: string): Promise<void> {
	const normalized = normalizePath(folderPath.trim());
	if (!normalized) return;

	const parts = normalized.split('/').filter(Boolean);
	let current = '';
	for (const part of parts) {
		current = current ? `${current}/${part}` : part;
		const existing = plugin.app.vault.getAbstractFileByPath(current);
		if (!existing) {
			await plugin.app.vault.createFolder(current);
		}
	}
}

export function renderArticleMarkdown(
	template: string,
	article: FeedArticle,
	feed: FeedSubscription | undefined,
	folderName: string
): string {
	const bodyMarkdown = htmlToMarkdown(article.contentHtml || article.summary, article.link) || article.summary;
	const tags = (article.categories || [])
		.map((t) => `"${escapeYamlDoubleQuotes(t)}"`)
		.join(', ');

	const replacements: Record<string, string> = {
		title: escapeYamlDoubleQuotes(article.title),
		link: article.link || '',
		feedTitle: escapeYamlDoubleQuotes(feed?.title || 'Unknown Feed'),
		author: escapeYamlDoubleQuotes(article.author || ''),
		publishedAt: formatIsoDate(article.publishedAt || article.fetchedAt),
		savedAt: formatIsoDate(Date.now()),
		folder: escapeYamlDoubleQuotes(folderName),
		tags,
		summary: escapeYamlDoubleQuotes(article.summary || ''),
		content: bodyMarkdown,
	};

	let output = template;
	for (const [key, val] of Object.entries(replacements)) {
		output = output.split(`{{${key}}}`).join(val);
	}
	return output;
}

export async function saveArticleToVault(
	plugin: FeedPlugin,
	article: FeedArticle
): Promise<TFile> {
	const data = plugin.store.getData();
	const settings = data.settings;
	const feed = data.feeds[article.feedId];
	const folder = feed?.folderId ? data.folders[feed.folderId] : undefined;
	const folderName = folder && !folder.deletedAt ? folder.name : '';

	// Check if already saved and file still exists
	const existingState = plugin.store.getArticleState(article.id);
	if (existingState.savedNotePath) {
		const existingFile = plugin.app.vault.getAbstractFileByPath(existingState.savedNotePath);
		if (existingFile instanceof TFile) {
			return existingFile;
		}
	}

	const destFolder = normalizePath(settings.savedArticlesFolder || 'Feed/Saved');
	await ensureFolderExists(plugin, destFolder);

	const baseName = sanitizeFileName(article.title);
	let targetPath = normalizePath(`${destFolder}/${baseName}.md`);
	let counter = 2;
	while (plugin.app.vault.getAbstractFileByPath(targetPath)) {
		targetPath = normalizePath(`${destFolder}/${baseName} (${counter}).md`);
		counter++;
	}

	const markdown = renderArticleMarkdown(
		settings.savedArticleTemplate,
		article,
		feed,
		folderName
	);

	const createdFile = await plugin.app.vault.create(targetPath, markdown);
	await plugin.store.setArticleSavedNotePath(article.id, createdFile.path);
	return createdFile;
}
