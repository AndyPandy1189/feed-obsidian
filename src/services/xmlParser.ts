export interface XmlNode {
	tag: string; // lowercase local or prefixed tag name
	localName: string; // lowercase tag without namespace prefix
	attrs: Record<string, string>;
	children: XmlNode[];
	text: string;
}

const NAMED_ENTITIES: Record<string, string> = {
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	nbsp: ' ',
	mdash: '—',
	ndash: '–',
	hellip: '…',
	lsquo: '‘',
	rsquo: '’',
	ldquo: '“',
	rdquo: '”',
	copy: '©',
	reg: '®',
	trade: '™',
};

export function decodeXmlEntities(input: string): string {
	if (!input || !input.includes('&')) return input;
	return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity: string) => {
		if (entity.startsWith('#x') || entity.startsWith('#X')) {
			const code = parseInt(entity.slice(2), 16);
			return Number.isFinite(code) ? String.fromCodePoint(code) : full;
		}
		if (entity.startsWith('#')) {
			const code = parseInt(entity.slice(1), 10);
			return Number.isFinite(code) ? String.fromCodePoint(code) : full;
		}
		const lower = entity.toLowerCase();
		return NAMED_ENTITIES[lower] ?? full;
	});
}

function parseAttributes(attrString: string): Record<string, string> {
	const attrs: Record<string, string> = {};
	const attrRegex = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
	let match: RegExpExecArray | null;
	while ((match = attrRegex.exec(attrString)) !== null) {
		const name = match[1].toLowerCase();
		const value = match[2] ?? match[3] ?? match[4] ?? '';
		attrs[name] = decodeXmlEntities(value);
	}
	return attrs;
}

/**
 * Tolerant, zero-dependency XML parser tailored for real-world RSS, Atom, and OPML feeds.
 * Unlike strict browser DOMParser('text/xml'), this gracefully handles undeclared XML
 * namespaces (e.g., media:, dc:, content:), unescaped ampersands, and CDATA sections.
 */
export function parseXml(xml: string): XmlNode {
	const root: XmlNode = {
		tag: '#root',
		localName: '#root',
		attrs: {},
		children: [],
		text: '',
	};

	const stack: XmlNode[] = [root];
	const len = xml.length;
	let i = 0;

	while (i < len) {
		const lt = xml.indexOf('<', i);
		if (lt === -1) {
			const tail = xml.slice(i);
			if (tail) {
				stack[stack.length - 1].text += decodeXmlEntities(tail);
			}
			break;
		}

		if (lt > i) {
			const textChunk = xml.slice(i, lt);
			stack[stack.length - 1].text += decodeXmlEntities(textChunk);
		}

		// CDATA
		if (xml.startsWith('<![CDATA[', lt)) {
			const end = xml.indexOf(']]>', lt + 9);
			if (end === -1) {
				stack[stack.length - 1].text += xml.slice(lt + 9);
				break;
			}
			stack[stack.length - 1].text += xml.slice(lt + 9, end);
			i = end + 3;
			continue;
		}

		// Comment
		if (xml.startsWith('<!--', lt)) {
			const end = xml.indexOf('-->', lt + 4);
			if (end === -1) break;
			i = end + 3;
			continue;
		}

		// Processing instruction or XML declaration
		if (xml.startsWith('<?', lt)) {
			const end = xml.indexOf('?>', lt + 2);
			if (end === -1) break;
			i = end + 2;
			continue;
		}

		// DOCTYPE or other declaration
		if (xml.startsWith('<!', lt)) {
			const end = xml.indexOf('>', lt + 2);
			if (end === -1) break;
			i = end + 1;
			continue;
		}

		// Find end of tag (respecting quotes)
		let gt = lt + 1;
		let quote: string | null = null;
		while (gt < len) {
			const ch = xml[gt];
			if (quote) {
				if (ch === quote) quote = null;
			} else if (ch === '"' || ch === "'") {
				quote = ch;
			} else if (ch === '>') {
				break;
			}
			gt++;
		}
		if (gt >= len) break;

		const rawTag = xml.slice(lt + 1, gt).trim();
		i = gt + 1;

		if (!rawTag) continue;

		// Closing tag
		if (rawTag.startsWith('/')) {
			const closeTag = rawTag.slice(1).trim().toLowerCase();
			for (let s = stack.length - 1; s >= 1; s--) {
				if (stack[s].tag === closeTag || stack[s].localName === closeTag) {
					stack.length = s;
					break;
				}
			}
			continue;
		}

		const selfClosing = rawTag.endsWith('/');
		const cleanTag = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
		const spaceIdx = cleanTag.search(/\s/);
		const tagName = (spaceIdx === -1 ? cleanTag : cleanTag.slice(0, spaceIdx)).toLowerCase();
		const attrPart = spaceIdx === -1 ? '' : cleanTag.slice(spaceIdx + 1);
		const colonIdx = tagName.indexOf(':');
		const localName = colonIdx === -1 ? tagName : tagName.slice(colonIdx + 1);

		const node: XmlNode = {
			tag: tagName,
			localName,
			attrs: attrPart ? parseAttributes(attrPart) : {},
			children: [],
			text: '',
		};

		stack[stack.length - 1].children.push(node);
		if (!selfClosing) {
			stack.push(node);
		}
	}

	return root;
}

export function findChild(node: XmlNode, ...tagNames: string[]): XmlNode | undefined {
	const lowered = tagNames.map((t) => t.toLowerCase());
	return node.children.find((c) => lowered.includes(c.tag) || lowered.includes(c.localName));
}

export function findChildren(node: XmlNode, ...tagNames: string[]): XmlNode[] {
	const lowered = tagNames.map((t) => t.toLowerCase());
	return node.children.filter((c) => lowered.includes(c.tag) || lowered.includes(c.localName));
}

export function getChildText(node: XmlNode, ...tagNames: string[]): string {
	for (const name of tagNames) {
		const lower = name.toLowerCase();
		const child = node.children.find((c) => c.tag === lower || c.localName === lower);
		if (child) {
			const text = getNodeText(child).trim();
			if (text) return text;
		}
	}
	return '';
}

export function getNodeText(node: XmlNode): string {
	if (node.children.length === 0) {
		return node.text;
	}
	let acc = node.text;
	for (const child of node.children) {
		acc += getNodeText(child);
	}
	return acc;
}
