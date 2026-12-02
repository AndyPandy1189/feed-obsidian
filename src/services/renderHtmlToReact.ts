import * as React from 'react';
import { resolveUrl } from './htmlUtils';
import { ReadableBlock, TtsHighlightState } from './tts';

const VOID_TAGS = new Set(['br', 'hr', 'img']);

const SAFE_RENDER_TAGS = new Set([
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

const SKIP_SUBTREE_TAGS = new Set([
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
]);

const LEAF_BLOCK_TAGS = new Set([
	'p',
	'h1',
	'h2',
	'h3',
	'h4',
	'h5',
	'h6',
	'li',
	'blockquote',
	'figcaption',
	'dt',
	'dd',
	'summary',
	'tr',
]);

const CONTAINER_BLOCK_TAGS = new Set([
	'div',
	'section',
	'article',
	'ul',
	'ol',
	'dl',
	'figure',
	'table',
	'thead',
	'tbody',
	'tfoot',
	'details',
	'blockquote',
	'li',
]);

export interface ParsedArticleDom {
	root: Element | null;
	blocks: ReadableBlock[];
	elementToBlockIndex: Map<Element, number>;
}

function normalizeTextChunk(raw: string): string {
	return raw.replace(/\s+/g, ' ');
}

function hasNestedBlockElement(el: Element): boolean {
	for (let i = 0; i < el.children.length; i++) {
		const child = el.children[i];
		const tag = child.tagName.toLowerCase();
		if (LEAF_BLOCK_TAGS.has(tag) || CONTAINER_BLOCK_TAGS.has(tag) || tag === 'pre') {
			return true;
		}
		if (hasNestedBlockElement(child)) {
			return true;
		}
	}
	return false;
}

function collectNormalizedText(node: Node): string {
	if (node.nodeType === Node.TEXT_NODE) {
		return normalizeTextChunk(node.textContent || '');
	}
	if (node.nodeType !== Node.ELEMENT_NODE) {
		return '';
	}
	const el = node as Element;
	const tag = el.tagName.toLowerCase();
	if (SKIP_SUBTREE_TAGS.has(tag) || tag === 'pre') {
		return '';
	}
	if (tag === 'br') {
		return ' ';
	}
	let acc = '';
	el.childNodes.forEach((child) => {
		acc += collectNormalizedText(child);
	});
	return acc;
}

/**
 * Parses sanitized article HTML once and identifies every readable block element
 * (starting at blockIndex = 1; blockIndex = 0 is reserved for the article's title).
 */
export function parseArticleForReading(
	title: string,
	contentHtml?: string,
	summary?: string
): ParsedArticleDom {
	const blocks: ReadableBlock[] = [];
	const cleanTitle = normalizeTextChunk(title || '').trim();
	if (cleanTitle) {
		blocks.push({ blockIndex: 0, text: cleanTitle });
	}

	const elementToBlockIndex = new Map<Element, number>();
	const htmlToParse = contentHtml?.trim()
		? contentHtml
		: summary?.trim()
			? `<p>${summary.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`
			: '';

	if (!htmlToParse || typeof DOMParser === 'undefined') {
		return { root: null, blocks, elementToBlockIndex };
	}

	const parser = new DOMParser();
	const doc = parser.parseFromString(`<div>${htmlToParse}</div>`, 'text/html');
	const root = doc.body.firstElementChild;
	if (!root) {
		return { root: null, blocks, elementToBlockIndex };
	}

	let nextBlockIndex = 1;

	const discoverBlocks = (container: Element) => {
		for (let i = 0; i < container.children.length; i++) {
			const el = container.children[i];
			const tag = el.tagName.toLowerCase();

			if (SKIP_SUBTREE_TAGS.has(tag) || tag === 'pre') {
				continue;
			}

			const isBlockCandidate = LEAF_BLOCK_TAGS.has(tag) || tag === 'div' || tag === 'section' || tag === 'article';
			if (isBlockCandidate && !hasNestedBlockElement(el)) {
				const text = collectNormalizedText(el);
				if (text.trim()) {
					const idx = nextBlockIndex++;
					elementToBlockIndex.set(el, idx);
					blocks.push({ blockIndex: idx, text });
				}
				continue;
			}

			// Otherwise recurse into nested children (e.g., <ul> -> <li>, <div> -> <p>, <blockquote> -> <p>)
			if (el.children.length > 0) {
				discoverBlocks(el);
			}
		}
	};

	discoverBlocks(root);

	// Fallback if the HTML had bare inline text with no block wrappers at all
	if (blocks.length <= 1) {
		const fallbackText = collectNormalizedText(root);
		if (fallbackText.trim()) {
			const idx = nextBlockIndex++;
			elementToBlockIndex.set(root, idx);
			blocks.push({ blockIndex: idx, text: fallbackText });
		}
	}

	return { root, blocks, elementToBlockIndex };
}

/**
 * Renders plain text (such as the article's H1 title) with optional word double-highlight.
 */
export function renderHighlightedText(
	text: string,
	wordStart: number,
	wordEnd: number
): React.ReactNode {
	if (!text) return null;
	if (wordStart < 0 || wordEnd <= wordStart || wordStart >= text.length) {
		return text;
	}
	const s = Math.max(0, wordStart);
	const e = Math.min(text.length, wordEnd);
	const parts: React.ReactNode[] = [];
	if (s > 0) parts.push(text.slice(0, s));
	parts.push(
		React.createElement('mark', { key: 'tts-title-word', className: 'feed-tts-active-word' }, text.slice(s, e))
	);
	if (e < text.length) parts.push(text.slice(e));
	return parts;
}

/**
 * Computes the clicked character offset inside a rendered block element so clicking
 * a specific line or sentence in a long paragraph jumps TTS right to that sentence.
 */
export function getClickedOffsetInBlock(
	blockEl: HTMLElement,
	clientX: number,
	clientY: number
): number | undefined {
	let targetNode: Node | null = null;
	let targetOffset = 0;

	const doc = document as Document & {
		caretRangeFromPoint?: (x: number, y: number) => Range | null;
		caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
	};

	if (typeof doc.caretRangeFromPoint === 'function') {
		const range = doc.caretRangeFromPoint(clientX, clientY);
		if (range) {
			targetNode = range.startContainer;
			targetOffset = range.startOffset;
		}
	} else if (typeof doc.caretPositionFromPoint === 'function') {
		const pos = doc.caretPositionFromPoint(clientX, clientY);
		if (pos) {
			targetNode = pos.offsetNode;
			targetOffset = pos.offset;
		}
	}

	if (!targetNode || !blockEl.contains(targetNode)) {
		return undefined;
	}

	// Walk text nodes inside blockEl up to targetNode using identical normalization
	let offset = 0;
	let found = false;

	const walk = (node: Node) => {
		if (found) return;
		if (node === targetNode) {
			if (node.nodeType === Node.TEXT_NODE) {
				const slice = (node.textContent || '').slice(0, targetOffset);
				offset += normalizeTextChunk(slice).length;
			}
			found = true;
			return;
		}
		if (node.nodeType === Node.TEXT_NODE) {
			offset += normalizeTextChunk(node.textContent || '').length;
			return;
		}
		if (node.nodeType === Node.ELEMENT_NODE) {
			const tag = (node as Element).tagName.toLowerCase();
			if (tag === 'br') {
				offset += 1;
				return;
			}
			for (let i = 0; i < node.childNodes.length; i++) {
				walk(node.childNodes[i]);
				if (found) return;
			}
		}
	};

	walk(blockEl);
	return found ? offset : undefined;
}

export interface RenderArticleOptions {
	baseUrl?: string;
	ttsSelectable?: boolean;
	highlight?: TtsHighlightState | null;
	onSelectBlock?: (blockIndex: number, offsetInBlock?: number) => void;
}

/**
 * Renders parsed article DOM into React elements with zero dangerouslySetInnerHTML,
 * supporting Speechify-style block highlighting, active-word double highlighting,
 * and click-any-line-to-read interaction.
 */
export function renderParsedArticleToReact(
	parsed: ParsedArticleDom,
	options: RenderArticleOptions = {}
): React.ReactNode {
	const { root, elementToBlockIndex } = parsed;
	if (!root) return null;

	const { baseUrl, ttsSelectable = false, highlight = null, onSelectBlock } = options;
	let keyCounter = 0;

	const renderTextWithHighlight = (
		rawText: string,
		cursorRef: { pos: number },
		activeWordStart: number,
		activeWordEnd: number
	): React.ReactNode => {
		const normalized = normalizeTextChunk(rawText);
		const nodeStart = cursorRef.pos;
		const nodeEnd = nodeStart + normalized.length;
		cursorRef.pos = nodeEnd;

		if (
			activeWordStart < 0 ||
			activeWordEnd <= activeWordStart ||
			nodeEnd <= activeWordStart ||
			nodeStart >= activeWordEnd
		) {
			return normalized;
		}

		const relStart = Math.max(0, activeWordStart - nodeStart);
		const relEnd = Math.min(normalized.length, activeWordEnd - nodeStart);

		const pieces: React.ReactNode[] = [];
		if (relStart > 0) {
			pieces.push(normalized.slice(0, relStart));
		}
		pieces.push(
			React.createElement(
				'mark',
				{ key: `w_${keyCounter++}`, className: 'feed-tts-active-word' },
				normalized.slice(relStart, relEnd)
			)
		);
		if (relEnd < normalized.length) {
			pieces.push(normalized.slice(relEnd));
		}
		return pieces;
	};

	const convertNode = (
		node: Node,
		activeBlockCursor: { pos: number } | null
	): React.ReactNode => {
		if (node.nodeType === Node.TEXT_NODE) {
			const raw = node.textContent || '';
			if (activeBlockCursor && highlight) {
				return renderTextWithHighlight(
					raw,
					activeBlockCursor,
					highlight.wordStartInBlock,
					highlight.wordEndInBlock
				);
			}
			return raw;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) {
			return null;
		}

		const el = node as Element;
		const tag = el.tagName.toLowerCase();

		if (SKIP_SUBTREE_TAGS.has(tag)) {
			return null;
		}

		const blockIndex = elementToBlockIndex.get(el);
		const isActiveBlock =
			blockIndex !== undefined && highlight !== null && highlight.blockIndex === blockIndex;

		// Start a fresh character cursor when entering the currently spoken block
		const childCursor = isActiveBlock ? { pos: 0 } : activeBlockCursor;

		if (tag === 'br' && childCursor) {
			childCursor.pos += 1;
		}

		const children: React.ReactNode[] = [];
		el.childNodes.forEach((child) => {
			const converted = convertNode(child, childCursor);
			if (converted !== null && converted !== undefined && converted !== '') {
				children.push(converted);
			}
		});

		if (!SAFE_RENDER_TAGS.has(tag)) {
			if (children.length === 0) return null;
			return React.createElement(React.Fragment, { key: `f_${keyCounter++}` }, ...children);
		}

		const props: Record<string, unknown> = {
			key: `n_${keyCounter++}`,
		};

		if (blockIndex !== undefined) {
			props['data-tts-block'] = blockIndex;
			const classes: string[] = [];
			if (ttsSelectable) classes.push('feed-tts-selectable-block');
			if (isActiveBlock) classes.push('feed-tts-active-block');
			if (classes.length > 0) {
				props.className = classes.join(' ');
			}
			if (ttsSelectable && onSelectBlock) {
				props.onClick = (e: React.MouseEvent<HTMLElement>) => {
					const target = e.target as HTMLElement | null;
					if (target && target.closest('a')) {
						return;
					}
					const selection = window.getSelection()?.toString();
					if (selection && selection.length > 0) {
						return;
					}
					const offset = getClickedOffsetInBlock(e.currentTarget, e.clientX, e.clientY);
					onSelectBlock(blockIndex, offset);
				};
			}
		}

		if (tag === 'a') {
			const safeHref = resolveUrl(el.getAttribute('href') || undefined, baseUrl);
			if (safeHref) {
				props.href = safeHref;
				props.target = '_blank';
				props.rel = 'noopener noreferrer';
			}
		} else if (tag === 'img') {
			const safeSrc = resolveUrl(
				el.getAttribute('src') || el.getAttribute('data-src') || undefined,
				baseUrl
			);
			if (!safeSrc) return null;
			props.src = safeSrc;
			props.alt = el.getAttribute('alt') || '';
			props.loading = 'lazy';
			const title = el.getAttribute('title');
			if (title) props.title = title;
			return React.createElement('img', props);
		} else if (tag === 'th' || tag === 'td') {
			const colSpan = parseInt(el.getAttribute('colspan') || '', 10);
			const rowSpan = parseInt(el.getAttribute('rowspan') || '', 10);
			if (Number.isFinite(colSpan) && colSpan > 1) props.colSpan = colSpan;
			if (Number.isFinite(rowSpan) && rowSpan > 1) props.rowSpan = rowSpan;
		}

		const titleAttr = el.getAttribute('title');
		if (titleAttr && tag !== 'img') {
			props.title = titleAttr;
		}

		if (VOID_TAGS.has(tag)) {
			return React.createElement(tag, props);
		}

		return React.createElement(tag, props, ...children);
	};

	// If fallback assigned blockIndex to root itself, render root as a wrapper div
	if (elementToBlockIndex.has(root)) {
		return convertNode(root, null);
	}

	const nodes: React.ReactNode[] = [];
	root.childNodes.forEach((child) => {
		const converted = convertNode(child, null);
		if (converted !== null && converted !== undefined && converted !== '') {
			nodes.push(converted);
		}
	});
	return nodes;
}

/**
 * Simple standalone helper preserved for backwards compatibility.
 */
export function renderHtmlToReact(html: string, baseUrl?: string): React.ReactNode {
	const parsed = parseArticleForReading('', html);
	return renderParsedArticleToReact(parsed, { baseUrl });
}
