import { FeedFolder, FeedSubscription, OpmlFeedEntry } from '../types';
import { findChild, findChildren, parseXml, XmlNode } from './xmlParser';

function escapeXml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

/**
 * Parses an OPML 1.0 / 2.0 XML document into a flat list of feed entries with optional folder names.
 */
export function parseOpml(opmlXml: string): OpmlFeedEntry[] {
	const root = parseXml(opmlXml);
	const opml = findChild(root, 'opml') || root;
	const body = findChild(opml, 'body') || opml;
	const entries: OpmlFeedEntry[] = [];
	const seenUrls = new Set<string>();

	const walkOutlines = (nodes: XmlNode[], currentFolder: string | null) => {
		for (const node of nodes) {
			const xmlUrl = (node.attrs['xmlurl'] || node.attrs['url'] || '').trim();
			const title = (node.attrs['title'] || node.attrs['text'] || '').trim();
			const htmlUrl = (node.attrs['htmlurl'] || '').trim() || undefined;
			const childOutlines = findChildren(node, 'outline');

			if (xmlUrl) {
				const key = xmlUrl.toLowerCase();
				if (!seenUrls.has(key)) {
					seenUrls.add(key);
					entries.push({
						title: title || xmlUrl,
						url: xmlUrl,
						siteUrl: htmlUrl,
						folderName: currentFolder,
					});
				}
			} else if (childOutlines.length > 0) {
				const nextFolder = title || currentFolder;
				walkOutlines(childOutlines, nextFolder);
			}
		}
	};

	walkOutlines(findChildren(body, 'outline'), null);
	return entries;
}

/**
 * Generates an OPML 2.0 XML string from active folders and feed subscriptions.
 */
export function generateOpml(
	folders: FeedFolder[],
	feeds: FeedSubscription[],
	title = 'Obsidian Feed Subscriptions'
): string {
	const activeFolders = folders.filter((f) => !f.deletedAt).sort((a, b) => a.name.localeCompare(b.name));
	const activeFeeds = feeds.filter((f) => !f.deletedAt).sort((a, b) => a.title.localeCompare(b.title));

	const byFolder = new Map<string | null, FeedSubscription[]>();
	for (const feed of activeFeeds) {
		const list = byFolder.get(feed.folderId) || [];
		list.push(feed);
		byFolder.set(feed.folderId, list);
	}

	const lines: string[] = [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<opml version="2.0">',
		'  <head>',
		`    <title>${escapeXml(title)}</title>`,
		`    <dateCreated>${new Date().toUTCString()}</dateCreated>`,
		'  </head>',
		'  <body>',
	];

	const formatFeedOutline = (feed: FeedSubscription, indent: string) => {
		const htmlAttr = feed.siteUrl ? ` htmlUrl="${escapeXml(feed.siteUrl)}"` : '';
		return `${indent}<outline type="rss" text="${escapeXml(feed.title)}" title="${escapeXml(feed.title)}" xmlUrl="${escapeXml(feed.url)}"${htmlAttr}/>`;
	};

	for (const folder of activeFolders) {
		const folderFeeds = byFolder.get(folder.id) || [];
		if (folderFeeds.length === 0) continue;
		lines.push(`    <outline text="${escapeXml(folder.name)}" title="${escapeXml(folder.name)}">`);
		for (const feed of folderFeeds) {
			lines.push(formatFeedOutline(feed, '      '));
		}
		lines.push('    </outline>');
	}

	const uncategorized = byFolder.get(null) || [];
	for (const feed of uncategorized) {
		lines.push(formatFeedOutline(feed, '    '));
	}

	lines.push('  </body>');
	lines.push('</opml>');
	return lines.join('\n');
}
