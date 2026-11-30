import { ParsedFeed, ParsedFeedItem } from '../types';
import {
	createSummary,
	extractFirstImageUrl,
	resolveUrl,
	sanitizeArticleHtml,
	stripHtmlToText,
} from './htmlUtils';
import { findChild, findChildren, getChildText, getNodeText, parseXml, XmlNode } from './xmlParser';

function parseDateMs(raw: string | undefined): number {
	if (!raw) return 0;
	const parsed = Date.parse(raw.trim());
	return Number.isFinite(parsed) ? parsed : 0;
}

function getFaviconFromUrl(siteOrFeedUrl?: string): string | undefined {
	if (!siteOrFeedUrl) return undefined;
	try {
		const u = new URL(siteOrFeedUrl);
		return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(u.hostname)}&sz=64`;
	} catch {
		return undefined;
	}
}

function extractMediaImage(node: XmlNode, baseUrl?: string): string | undefined {
	const mediaNodes = [
		...findChildren(node, 'media:thumbnail', 'media:content', 'enclosure', 'itunes:image'),
	];

	// Also check inside media:group
	const mediaGroups = findChildren(node, 'media:group');
	for (const group of mediaGroups) {
		mediaNodes.push(...findChildren(group, 'media:thumbnail', 'media:content'));
	}

	for (const media of mediaNodes) {
		const url = media.attrs['url'] || media.attrs['href'];
		if (!url) continue;
		const type = (media.attrs['type'] || '').toLowerCase();
		const medium = (media.attrs['medium'] || '').toLowerCase();
		const isImage =
			media.tag === 'media:thumbnail' ||
			media.tag === 'itunes:image' ||
			medium === 'image' ||
			type.startsWith('image/') ||
			/\.(jpe?g|png|webp|gif|avif)(\?.*)?$/i.test(url);

		if (isImage) {
			const resolved = resolveUrl(url, baseUrl);
			if (resolved) return resolved;
		}
	}
	return undefined;
}

function parseJsonFeed(text: string, feedUrl: string): ParsedFeed {
	const json = JSON.parse(text) as {
		title?: string;
		home_page_url?: string;
		description?: string;
		icon?: string;
		favicon?: string;
		items?: Array<{
			id?: string;
			url?: string;
			external_url?: string;
			title?: string;
			content_html?: string;
			content_text?: string;
			summary?: string;
			image?: string;
			banner_image?: string;
			date_published?: string;
			date_modified?: string;
			author?: { name?: string };
			authors?: Array<{ name?: string }>;
			tags?: string[];
		}>;
	};

	const siteUrl = resolveUrl(json.home_page_url, feedUrl) || feedUrl;
	const items: ParsedFeedItem[] = [];

	for (const entry of json.items || []) {
		const link = resolveUrl(entry.url || entry.external_url, siteUrl) || siteUrl;
		const rawHtml =
			entry.content_html ||
			(entry.content_text ? `<p>${entry.content_text.replace(/\n\n+/g, '</p><p>').replace(/\n/g, '<br/>')}</p>` : '') ||
			entry.summary ||
			'';
		const contentHtml = sanitizeArticleHtml(rawHtml, link);
		const summary = createSummary(entry.summary || entry.content_text || contentHtml);
		const imageUrl =
			resolveUrl(entry.banner_image || entry.image, link) || extractFirstImageUrl(rawHtml, link);
		const author =
			entry.authors?.map((a) => a.name).filter(Boolean).join(', ') || entry.author?.name || undefined;
		const publishedAt =
			parseDateMs(entry.date_published) || parseDateMs(entry.date_modified) || Date.now();

		items.push({
			guid: entry.id || link,
			title: stripHtmlToText(entry.title || '') || 'Untitled',
			link,
			author,
			publishedAt,
			summary,
			contentHtml,
			imageUrl,
			categories: entry.tags?.filter(Boolean),
		});
	}

	return {
		title: stripHtmlToText(json.title || '') || feedUrl,
		siteUrl,
		description: json.description ? stripHtmlToText(json.description) : undefined,
		faviconUrl: resolveUrl(json.favicon || json.icon, siteUrl) || getFaviconFromUrl(siteUrl),
		items,
	};
}

function parseAtomFeed(feedNode: XmlNode, feedUrl: string): ParsedFeed {
	const title = stripHtmlToText(getChildText(feedNode, 'title')) || feedUrl;
	const links = findChildren(feedNode, 'link');
	const altLink =
		links.find((l) => (l.attrs['rel'] || 'alternate') === 'alternate')?.attrs['href'] ||
		links[0]?.attrs['href'];
	const siteUrl = resolveUrl(altLink, feedUrl) || feedUrl;
	const description = stripHtmlToText(getChildText(feedNode, 'subtitle')) || undefined;
	const iconUrl = resolveUrl(getChildText(feedNode, 'icon', 'logo'), siteUrl);

	const entries = findChildren(feedNode, 'entry');
	const items: ParsedFeedItem[] = [];

	for (const entry of entries) {
		const entryLinks = findChildren(entry, 'link');
		const entryHref =
			entryLinks.find((l) => (l.attrs['rel'] || 'alternate') === 'alternate')?.attrs['href'] ||
			entryLinks[0]?.attrs['href'] ||
			'';
		const link = resolveUrl(entryHref, siteUrl) || siteUrl;
		const guid = getChildText(entry, 'id') || link;
		const itemTitle = stripHtmlToText(getChildText(entry, 'title')) || 'Untitled';

		const authorNode = findChild(entry, 'author');
		const author = authorNode ? stripHtmlToText(getChildText(authorNode, 'name')) || undefined : undefined;

		const publishedAt =
			parseDateMs(getChildText(entry, 'published', 'updated', 'dc:date')) || Date.now();

		const rawContent = getChildText(entry, 'content', 'summary', 'media:description');
		const rawSummary = getChildText(entry, 'summary', 'content');
		const contentHtml = sanitizeArticleHtml(rawContent, link);
		const summary = createSummary(rawSummary || contentHtml);
		const imageUrl = extractMediaImage(entry, link) || extractFirstImageUrl(rawContent, link);

		const categories = findChildren(entry, 'category')
			.map((c) => c.attrs['label'] || c.attrs['term'] || getNodeText(c).trim())
			.filter(Boolean);

		items.push({
			guid,
			title: itemTitle,
			link,
			author,
			publishedAt,
			summary,
			contentHtml,
			imageUrl,
			categories: categories.length > 0 ? categories : undefined,
		});
	}

	return {
		title,
		siteUrl,
		description,
		faviconUrl: iconUrl || getFaviconFromUrl(siteUrl),
		items,
	};
}

function parseRssFeed(root: XmlNode, feedUrl: string): ParsedFeed {
	const rssNode = findChild(root, 'rss', 'rdf', 'rdf:rdf') || root;
	const channel = findChild(rssNode, 'channel') || rssNode;

	const title = stripHtmlToText(getChildText(channel, 'title')) || feedUrl;
	const rawLink = getChildText(channel, 'link');
	const siteUrl = resolveUrl(rawLink, feedUrl) || feedUrl;
	const description = stripHtmlToText(getChildText(channel, 'description')) || undefined;

	const imageNode = findChild(channel, 'image');
	const channelImg = imageNode ? resolveUrl(getChildText(imageNode, 'url'), siteUrl) : undefined;

	// RSS 2.0 puts <item> inside <channel>; RSS 1.0 (RDF) puts <item> directly inside <rdf:RDF>
	const itemNodes = [
		...findChildren(channel, 'item'),
		...(channel !== rssNode ? findChildren(rssNode, 'item') : []),
	];

	const items: ParsedFeedItem[] = [];

	for (const item of itemNodes) {
		const rawItemLink = getChildText(item, 'link');
		const link = resolveUrl(rawItemLink, siteUrl) || siteUrl;
		const guid = getChildText(item, 'guid', 'id') || link;
		const itemTitle = stripHtmlToText(getChildText(item, 'title')) || 'Untitled';
		const author =
			stripHtmlToText(getChildText(item, 'dc:creator', 'author', 'creator')) || undefined;
		const publishedAt =
			parseDateMs(getChildText(item, 'pubdate', 'dc:date', 'published', 'updated', 'date')) ||
			Date.now();

		const encoded = getChildText(item, 'content:encoded', 'encoded');
		const desc = getChildText(item, 'description', 'summary', 'media:description');
		const rawContent = encoded || desc;
		const contentHtml = sanitizeArticleHtml(rawContent, link);
		const summary = createSummary(desc || contentHtml);
		const imageUrl = extractMediaImage(item, link) || extractFirstImageUrl(rawContent, link);

		const categories = findChildren(item, 'category')
			.map((c) => stripHtmlToText(getNodeText(c)))
			.filter(Boolean);

		items.push({
			guid,
			title: itemTitle,
			link,
			author,
			publishedAt,
			summary,
			contentHtml,
			imageUrl,
			categories: categories.length > 0 ? categories : undefined,
		});
	}

	return {
		title,
		siteUrl,
		description,
		faviconUrl: getFaviconFromUrl(siteUrl) || channelImg,
		items,
	};
}

/**
 * Parses an RSS 2.0, RSS 1.0 (RDF), Atom 1.0, or JSON Feed 1.0/1.1 document.
 */
export function parseFeedDocument(rawText: string, feedUrl: string): ParsedFeed {
	const trimmed = rawText.trim();
	if (!trimmed) {
		throw new Error('Empty response from feed URL.');
	}

	// JSON Feed
	if (trimmed.startsWith('{')) {
		return parseJsonFeed(trimmed, feedUrl);
	}

	const xmlRoot = parseXml(trimmed);
	const atomFeed = findChild(xmlRoot, 'feed');
	if (atomFeed) {
		return parseAtomFeed(atomFeed, feedUrl);
	}

	const rssOrRdf = findChild(xmlRoot, 'rss', 'rdf', 'rdf:rdf', 'channel');
	if (rssOrRdf) {
		return parseRssFeed(xmlRoot, feedUrl);
	}

	throw new Error('URL does not appear to be a valid RSS, Atom, or JSON feed.');
}

/**
 * Extracts RSS/Atom/JSON Feed <link rel="alternate"> URLs from an HTML page for feed auto-discovery.
 */
export function discoverFeedLinksFromHtml(html: string, pageUrl: string): Array<{ url: string; title?: string }> {
	const results: Array<{ url: string; title?: string }> = [];
	const seen = new Set<string>();
	const linkRegex = /<link\b[^>]*>/gi;
	let match: RegExpExecArray | null;

	while ((match = linkRegex.exec(html)) !== null) {
		const tag = match[0];
		const rel = tag.match(/\brel\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
		const relVal = (rel?.[1] || rel?.[2] || rel?.[3] || '').toLowerCase();
		if (!relVal.split(/\s+/).includes('alternate')) continue;

		const type = tag.match(/\btype\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
		const typeVal = (type?.[1] || type?.[2] || type?.[3] || '').toLowerCase();
		if (
			!typeVal.includes('rss+xml') &&
			!typeVal.includes('atom+xml') &&
			!typeVal.includes('feed+json') &&
			!typeVal.includes('application/xml') &&
			!typeVal.includes('text/xml')
		) {
			continue;
		}

		const href = tag.match(/\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
		const rawHref = href?.[1] || href?.[2] || href?.[3];
		const resolved = resolveUrl(rawHref, pageUrl);
		if (!resolved || seen.has(resolved)) continue;
		seen.add(resolved);

		const title = tag.match(/\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
		results.push({
			url: resolved,
			title: title?.[1] || title?.[2],
		});
	}

	return results;
}
