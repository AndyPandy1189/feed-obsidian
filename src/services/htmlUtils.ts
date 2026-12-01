import { decodeXmlEntities } from './xmlParser';

const BLOCKED_TAGS = [
	'script',
	'style',
	'iframe',
	'object',
	'embed',
	'form',
	'input',
	'button',
	'textarea',
	'select',
	'noscript',
	'template',
	'svg',
	'math',
];

const ALLOWED_TAGS = new Set([
	'p',
	'br',
	'hr',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'strong',
	'b',
	'em',
	'i',
	'u',
	's',
	'del',
	'mark',
	'small',
	'sub',
	'sup',
	'a',
	'img',
	'figure',
	'figcaption',
	'picture',
	'source',
	'ul',
	'ol',
	'li',
	'dl',
	'dt',
	'dd',
	'blockquote',
	'pre',
	'code',
	'table',
	'thead',
	'tbody',
	'tfoot',
	'tr',
	'th',
	'td',
	'div',
	'span',
	'article',
	'section',
	'details',
	'summary',
]);

export function resolveUrl(rawUrl: string | undefined, baseUrl?: string): string | undefined {
	if (!rawUrl) return undefined;
	const trimmed = rawUrl.trim();
	if (!trimmed) return undefined;
	if (/^(javascript|vbscript|data:text\/html)/i.test(trimmed)) return undefined;
	try {
		return baseUrl ? new URL(trimmed, baseUrl).toString() : new URL(trimmed).toString();
	} catch {
		if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
			return trimmed;
		}
		return undefined;
	}
}

export function stripHtmlToText(html: string): string {
	if (!html) return '';
	const withoutBlocked = html
		.replace(/<script[\s\S]*?<\/script>/gi, ' ')
		.replace(/<style[\s\S]*?<\/style>/gi, ' ');
	const stripped = withoutBlocked
		.replace(/<br\s*\/?>/gi, ' ')
		.replace(/<\/(p|div|li|h[1-6]|blockquote|tr)>/gi, ' ')
		.replace(/<[^>]+>/g, '');
	return decodeXmlEntities(stripped).replace(/\s+/g, ' ').trim();
}

export function createSummary(htmlOrText: string, maxLength = 240): string {
	const plain = stripHtmlToText(htmlOrText);
	if (plain.length <= maxLength) return plain;
	const slice = plain.slice(0, maxLength);
	const lastSpace = slice.lastIndexOf(' ');
	const cut = lastSpace > maxLength * 0.6 ? slice.slice(0, lastSpace) : slice;
	return `${cut.trim()}…`;
}

export const DEFAULT_READING_WPM = 240;

export function countWords(htmlOrText: string): number {
	const plain = stripHtmlToText(htmlOrText);
	if (!plain) return 0;
	return plain.split(/\s+/).filter(Boolean).length;
}

/**
 * Estimates reading time in whole minutes using 240 words per minute.
 * Returns 0 when no readable text is present.
 */
export function estimateReadingTimeMinutes(
	contentHtml?: string,
	summary?: string,
	wpm = DEFAULT_READING_WPM
): number {
	const words = countWords(contentHtml || summary || '');
	if (words === 0) return 0;
	return Math.max(1, Math.ceil(words / wpm));
}

export function formatReadingTime(minutes: number): string {
	if (minutes <= 0) return '';
	return `${minutes} min read`;
}

export function isLikelyTrackingPixel(url: string, width?: string | null, height?: string | null): boolean {
	if (width === '1' || height === '1' || width === '0' || height === '0') return true;
	const lower = url.toLowerCase();
	return (
		lower.includes('feedburner.com/~r/') ||
		lower.includes('pixel.wp.com') ||
		lower.includes('doubleclick.net') ||
		lower.includes('1x1') ||
		lower.includes('spacer.gif') ||
		lower.includes('tracking')
	);
}

export function extractFirstImageUrl(html: string, baseUrl?: string): string | undefined {
	if (!html) return undefined;
	const imgRegex = /<img\b[^>]*>/gi;
	let match: RegExpExecArray | null;
	while ((match = imgRegex.exec(html)) !== null) {
		const tag = match[0];
		const srcMatch =
			tag.match(/\b(?:src|data-src|data-lazy-src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
		const rawSrc = srcMatch?.[1] || srcMatch?.[2] || srcMatch?.[3];
		if (!rawSrc) continue;
		const widthMatch = tag.match(/\bwidth\s*=\s*["']?(\d+)["']?/i);
		const heightMatch = tag.match(/\bheight\s*=\s*["']?(\d+)["']?/i);
		const resolved = resolveUrl(decodeXmlEntities(rawSrc), baseUrl);
		if (!resolved) continue;
		if (isLikelyTrackingPixel(resolved, widthMatch?.[1], heightMatch?.[1])) continue;
		return resolved;
	}
	return undefined;
}

/**
 * Sanitizes article HTML for safe rendering in the clean Reader View.
 * Uses DOMParser when available (Obsidian Desktop & Mobile), with a strict regex fallback for Node tests.
 */
export function sanitizeArticleHtml(html: string, baseUrl?: string): string {
	if (!html) return '';

	if (typeof DOMParser !== 'undefined') {
		try {
			const parser = new DOMParser();
			const doc = parser.parseFromString(`<div>${html}</div>`, 'text/html');
			const container = doc.body.firstElementChild;
			if (!container) return '';

			const cleanNode = (node: Element) => {
				const children = Array.from(node.children);
				for (const child of children) {
					const tag = child.tagName.toLowerCase();
					if (BLOCKED_TAGS.includes(tag)) {
						child.remove();
						continue;
					}

					cleanNode(child);

					if (!ALLOWED_TAGS.has(tag)) {
						const parent = child.parentNode;
						if (parent) {
							while (child.firstChild) {
								parent.insertBefore(child.firstChild, child);
							}
							child.remove();
						}
						continue;
					}

					// Strip unsafe attributes and normalize URLs
					const attrs = Array.from(child.attributes);
					for (const attr of attrs) {
						const name = attr.name.toLowerCase();
						if (name.startsWith('on') || name === 'style' || name === 'class' || name === 'id') {
							child.removeAttribute(attr.name);
							continue;
						}
						if (tag === 'a' && name === 'href') {
							const safeHref = resolveUrl(attr.value, baseUrl);
							if (safeHref) {
								child.setAttribute('href', safeHref);
								child.setAttribute('target', '_blank');
								child.setAttribute('rel', 'noopener noreferrer');
							} else {
								child.removeAttribute('href');
							}
							continue;
						}
						if (tag === 'img') {
							if (name === 'src' || name === 'data-src') {
								const safeSrc = resolveUrl(attr.value, baseUrl);
								if (
									safeSrc &&
									!isLikelyTrackingPixel(safeSrc, child.getAttribute('width'), child.getAttribute('height'))
								) {
									child.setAttribute('src', safeSrc);
									child.setAttribute('loading', 'lazy');
								} else if (name === 'src') {
									child.remove();
									break;
								}
								if (name === 'data-src') child.removeAttribute(attr.name);
								continue;
							}
							if (name === 'alt' || name === 'title') continue;
							child.removeAttribute(attr.name);
							continue;
						}
						if ((tag === 'th' || tag === 'td') && (name === 'colspan' || name === 'rowspan')) {
							continue;
						}
						if (name !== 'href' && name !== 'title') {
							child.removeAttribute(attr.name);
						}
					}
				}
			};

			cleanNode(container);
			return container.innerHTML.trim();
		} catch {
			// Fall through to regex sanitizer
		}
	}

	// Fallback sanitizer for non-DOM environments
	let cleaned = html;
	for (const tag of BLOCKED_TAGS) {
		cleaned = cleaned.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}>`, 'gi'), '');
		cleaned = cleaned.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), '');
	}
	cleaned = cleaned.replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
	cleaned = cleaned.replace(/\s(?:href|src)\s*=\s*["']\s*javascript:[^"']*["']/gi, '');
	return cleaned.trim();
}

/**
 * Converts clean HTML into readable Obsidian-flavored Markdown for saving articles to vault notes.
 */
export function htmlToMarkdown(html: string, baseUrl?: string): string {
	if (!html) return '';
	let md = sanitizeArticleHtml(html, baseUrl);

	// Code blocks
	md = md.replace(/<pre[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, code: string) => {
		return `\n\n\`\`\`\n${decodeXmlEntities(code.replace(/<[^>]+>/g, '')).trim()}\n\`\`\`\n\n`;
	});
	md = md.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, code: string) => {
		return `\n\n\`\`\`\n${decodeXmlEntities(code.replace(/<[^>]+>/g, '')).trim()}\n\`\`\`\n\n`;
	});
	md = md.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, code: string) => {
		return `\`${decodeXmlEntities(code.replace(/<[^>]+>/g, '')).trim()}\``;
	});

	// Headings
	for (let level = 6; level >= 1; level--) {
		const hashes = '#'.repeat(level);
		md = md.replace(new RegExp(`<h${level}[^>]*>([\\s\\S]*?)<\\/h${level}>`, 'gi'), (_m, inner: string) => {
			return `\n\n${hashes} ${stripHtmlToText(inner)}\n\n`;
		});
	}

	// Images
	md = md.replace(/<img\b[^>]*>/gi, (tag: string) => {
		const srcMatch = tag.match(/\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/i);
		const altMatch = tag.match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
		const src = resolveUrl(srcMatch?.[1] || srcMatch?.[2], baseUrl);
		if (!src) return '';
		const alt = decodeXmlEntities(altMatch?.[1] || altMatch?.[2] || '').replace(/[\[\]]/g, '');
		return `\n\n![${alt}](${src})\n\n`;
	});

	// Links
	md = md.replace(/<a\b[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi, (_m, h1: string, h2: string, inner: string) => {
		const href = resolveUrl(h1 || h2, baseUrl);
		const text = stripHtmlToText(inner);
		if (!href) return text;
		return text ? `[${text}](${href})` : href;
	});

	// Inline formatting
	md = md.replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, '**$2**');
	md = md.replace(/<(em|i)[^>]*>([\s\S]*?)<\/\1>/gi, '*$2*');
	md = md.replace(/<(del|s)[^>]*>([\s\S]*?)<\/\1>/gi, '~~$2~~');

	// Blockquotes
	md = md.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
		const text = stripHtmlToText(inner);
		return `\n\n${text
			.split('\n')
			.map((line) => `> ${line.trim()}`)
			.join('\n')}\n\n`;
	});

	// Lists
	md = md.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
		return `\n- ${inner.replace(/<\/?p[^>]*>/gi, '').trim()}`;
	});
	md = md.replace(/<\/?(ul|ol)[^>]*>/gi, '\n\n');

	// Horizontal rules, line breaks, paragraphs
	md = md.replace(/<hr\s*\/?>/gi, '\n\n---\n\n');
	md = md.replace(/<br\s*\/?>/gi, '\n');
	md = md.replace(/<\/(p|div|section|article|figure|figcaption|tr)>/gi, '\n\n');
	md = md.replace(/<[^>]+>/g, '');

	md = decodeXmlEntities(md);
	md = md.replace(/[ \t]+\n/g, '\n');
	md = md.replace(/\n{3,}/g, '\n\n');
	return md.trim();
}
