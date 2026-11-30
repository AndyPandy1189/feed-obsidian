import * as React from 'react';
import { resolveUrl } from './htmlUtils';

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

/**
 * Converts sanitized article HTML into React elements via DOMParser without using
 * dangerouslySetInnerHTML or innerHTML assignments (Obsidian review guideline compliant).
 */
export function renderHtmlToReact(html: string, baseUrl?: string): React.ReactNode {
	if (!html) return null;

	if (typeof DOMParser === 'undefined') {
		return React.createElement('p', null, html);
	}

	const parser = new DOMParser();
	const doc = parser.parseFromString(`<div>${html}</div>`, 'text/html');
	const root = doc.body.firstElementChild;
	if (!root) return null;

	let keyCounter = 0;

	const convertNode = (node: Node): React.ReactNode => {
		if (node.nodeType === Node.TEXT_NODE) {
			return node.textContent;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) {
			return null;
		}

		const el = node as Element;
		const tag = el.tagName.toLowerCase();

		if (SKIP_SUBTREE_TAGS.has(tag)) {
			return null;
		}

		const children: React.ReactNode[] = [];
		el.childNodes.forEach((child) => {
			const converted = convertNode(child);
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

	const nodes: React.ReactNode[] = [];
	root.childNodes.forEach((child) => {
		const converted = convertNode(child);
		if (converted !== null && converted !== undefined && converted !== '') {
			nodes.push(converted);
		}
	});

	return nodes;
}
