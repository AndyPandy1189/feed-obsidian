import { requestUrl } from 'obsidian';
import { ParsedFeed } from '../types';
import { discoverFeedLinksFromHtml, parseFeedDocument } from './feedParser';

export interface FetchFeedResult {
	resolvedUrl: string;
	feed: ParsedFeed;
}

function ensureHttpProtocol(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (/^https?:\/\//i.test(trimmed)) return trimmed;
	return `https://${trimmed}`;
}

async function fetchUrlText(url: string): Promise<{ text: string; contentType: string }> {
	const response = await requestUrl({
		url,
		method: 'GET',
		headers: {
			Accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/xml, text/xml, text/html;q=0.8, */*;q=0.5',
			'User-Agent': 'Obsidian-Feed-Plugin/0.1.3',
		},
		throw: false,
	});

	if (response.status >= 400) {
		throw new Error(`HTTP ${response.status} while fetching ${url}`);
	}

	const contentType =
		response.headers?.['content-type'] || response.headers?.['Content-Type'] || '';
	return { text: response.text, contentType };
}

/**
 * Fetches and parses an RSS/Atom/JSON feed using Obsidian's cross-platform requestUrl
 * (works on Desktop and Mobile with no CORS issues). If the user supplies a website URL,
 * automatically discovers <link rel="alternate"> feeds from the HTML page.
 */
export async function fetchAndParseFeed(rawUrl: string, allowAutoDiscover = true): Promise<FetchFeedResult> {
	const url = ensureHttpProtocol(rawUrl);
	const { text, contentType } = await fetchUrlText(url);

	try {
		const feed = parseFeedDocument(text, url);
		return { resolvedUrl: url, feed };
	} catch (firstErr) {
		const looksHtml =
			contentType.toLowerCase().includes('text/html') ||
			/^\s*<(?:!doctype\s+html|html)\b/i.test(text);

		if (allowAutoDiscover && looksHtml) {
			const discovered = discoverFeedLinksFromHtml(text, url);
			for (const candidate of discovered) {
				try {
					const second = await fetchUrlText(candidate.url);
					const feed = parseFeedDocument(second.text, candidate.url);
					return { resolvedUrl: candidate.url, feed };
				} catch {
					// Try next discovered feed link
				}
			}
			throw new Error('No valid RSS, Atom, or JSON feed link was found on that webpage.');
		}

		throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
	}
}
