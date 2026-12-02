import { decodeXmlEntities } from './xmlParser';

export interface VoiceOption {
	voiceURI: string;
	name: string;
	lang: string;
	localService: boolean;
	default: boolean;
}

export interface ReadableBlock {
	blockIndex: number;
	text: string;
}

export interface SpeechChunk {
	chunkIndex: number;
	blockIndex: number;
	text: string;
	startInBlock: number;
	endInBlock: number;
}

export interface TtsHighlightState {
	blockIndex: number;
	chunkStartInBlock: number;
	chunkEndInBlock: number;
	wordStartInBlock: number;
	wordEndInBlock: number;
}

export interface WordSpan {
	start: number;
	end: number;
	text: string;
}

export interface GeminiBatchSegment {
	chunk: SpeechChunk;
	wordSpans: WordSpan[];
	wordWeights: number[];
	weightStart: number;
	weightEnd: number;
}

export interface GeminiBatch {
	startChunkIndex: number;
	endChunkIndex: number;
	text: string;
	segments: GeminiBatchSegment[];
	totalWeight: number;
}

const MAX_CHUNK_CHARS = 220;
export const DEFAULT_GEMINI_BATCH_MAX_CHARS = 1400;

const NATURAL_VOICE_KEYWORDS = [
	'natural',
	'neural',
	'premium',
	'enhanced',
	'online',
	'siri',
	'google',
	'aria',
	'ava',
	'andrew',
	'jenny',
	'guy',
	'zoe',
	'samantha',
	'daniel',
];

/**
 * Splits a single block's text into sentence-bounded chunks (<=220 chars) while preserving
 * exact [start, end) character offsets inside the original block string.
 * Uses no regex lookbehinds (iOS < 16.4 compatible).
 */
export function splitBlockTextIntoChunks(
	blockText: string
): Array<{ text: string; start: number; end: number }> {
	if (!blockText || !blockText.trim()) return [];

	const rawSpans: Array<{ start: number; end: number }> = [];
	const sentenceEndRegex = /[.!?…]+\s+/g;
	let lastIndex = 0;
	let match: RegExpExecArray | null;

	while ((match = sentenceEndRegex.exec(blockText)) !== null) {
		const end = match.index + match[0].length;
		rawSpans.push({ start: lastIndex, end });
		lastIndex = end;
	}
	if (lastIndex < blockText.length) {
		rawSpans.push({ start: lastIndex, end: blockText.length });
	}

	const result: Array<{ text: string; start: number; end: number }> = [];

	const pushTrimmedSpan = (rawStart: number, rawEnd: number) => {
		let s = rawStart;
		let e = rawEnd;
		while (s < e && /\s/.test(blockText[s])) s++;
		while (e > s && /\s/.test(blockText[e - 1])) e--;
		if (s < e) {
			result.push({
				text: blockText.slice(s, e),
				start: s,
				end: e,
			});
		}
	};

	for (const span of rawSpans) {
		let s = span.start;
		let e = span.end;
		while (s < e && /\s/.test(blockText[s])) s++;
		while (e > s && /\s/.test(blockText[e - 1])) e--;
		if (s >= e) continue;

		if (e - s <= MAX_CHUNK_CHARS) {
			pushTrimmedSpan(s, e);
			continue;
		}

		// Split very long sentences at clause or word boundaries while maintaining exact offsets
		let cursor = s;
		while (e - cursor > MAX_CHUNK_CHARS) {
			const windowStr = blockText.slice(cursor, cursor + MAX_CHUNK_CHARS);
			let splitOffset = Math.max(
				windowStr.lastIndexOf('; '),
				windowStr.lastIndexOf(': '),
				windowStr.lastIndexOf(', ')
			);
			if (splitOffset < MAX_CHUNK_CHARS * 0.45) {
				splitOffset = windowStr.lastIndexOf(' ');
			}
			if (splitOffset < MAX_CHUNK_CHARS * 0.3) {
				splitOffset = MAX_CHUNK_CHARS;
			} else {
				splitOffset += 1;
			}
			const nextCursor = cursor + splitOffset;
			pushTrimmedSpan(cursor, nextCursor);
			cursor = nextCursor;
			while (cursor < e && /\s/.test(blockText[cursor])) cursor++;
		}
		if (cursor < e) {
			pushTrimmedSpan(cursor, e);
		}
	}

	return result;
}

/**
 * Builds indexed SpeechChunks from ordered ReadableBlocks so every utterance maps 1:1
 * back to its exact rendered DOM block and character range for Speechify-style highlighting.
 */
export function buildSpeechChunksFromBlocks(blocks: ReadableBlock[]): SpeechChunk[] {
	const chunks: SpeechChunk[] = [];
	const firstBlockText = blocks[0]?.text.trim().toLowerCase() || '';

	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];
		const trimmed = block.text.trim();
		if (!trimmed) continue;

		// Skip duplicate heading if block 1 repeats the article title verbatim
		if (i === 1 && firstBlockText && trimmed.toLowerCase() === firstBlockText) {
			continue;
		}

		const spans = splitBlockTextIntoChunks(block.text);
		for (const span of spans) {
			chunks.push({
				chunkIndex: chunks.length,
				blockIndex: block.blockIndex,
				text: span.text,
				startInBlock: span.start,
				endInBlock: span.end,
			});
		}
	}

	return chunks;
}

/**
 * Extracts all word spans inside a chunk string (used for word-boundary resolution
 * and smooth word highlighting fallback when a voice does not emit onboundary events).
 */
export function extractWordSpans(text: string): WordSpan[] {
	const spans: WordSpan[] = [];
	const wordRegex = /\S+/g;
	let match: RegExpExecArray | null;
	while ((match = wordRegex.exec(text)) !== null) {
		spans.push({
			start: match.index,
			end: match.index + match[0].length,
			text: match[0],
		});
	}
	return spans;
}

/**
 * Given an utterance text and a charIndex/charLength from SpeechSynthesisEvent,
 * resolves the exact [start, end) word boundaries within that utterance string.
 */
export function resolveWordBounds(
	text: string,
	charIndex: number,
	charLength?: number
): { start: number; end: number } | null {
	if (!text || charIndex < 0 || charIndex >= text.length) return null;

	// Advance past leading whitespace if charIndex landed on a space
	let start = charIndex;
	while (start < text.length && /\s/.test(text[start])) {
		start++;
	}
	if (start >= text.length) return null;

	if (typeof charLength === 'number' && charLength > 0) {
		const end = Math.min(text.length, charIndex + charLength);
		if (end > start) {
			return { start, end };
		}
	}

	let end = start;
	while (end < text.length && !/\s/.test(text[end])) {
		end++;
	}
	return end > start ? { start, end } : null;
}

/**
 * Finds the best chunk index when the user clicks a block (and optionally a character offset inside it).
 */
export function findChunkIndexForBlock(
	chunks: SpeechChunk[],
	blockIndex: number,
	offsetInBlock?: number
): number {
	const blockChunks = chunks.filter((c) => c.blockIndex === blockIndex);
	if (blockChunks.length === 0) return -1;

	if (typeof offsetInBlock === 'number' && offsetInBlock >= 0) {
		const exact = blockChunks.find(
			(c) => offsetInBlock >= c.startInBlock && offsetInBlock <= c.endInBlock
		);
		if (exact) return exact.chunkIndex;

		// Pick closest chunk starting at or before the clicked offset
		let closest = blockChunks[0];
		for (const c of blockChunks) {
			if (c.startInBlock <= offsetInBlock) {
				closest = c;
			} else {
				break;
			}
		}
		return closest.chunkIndex;
	}

	return blockChunks[0].chunkIndex;
}

/**
 * Groups consecutive SpeechChunks (across multiple sentences/paragraphs) into a single
 * ~1,400-character batch for Gemini TTS so an article requires far fewer API requests
 * (avoiding RPM throttling) and gets smoother multi-sentence prosody.
 */
export function buildGeminiBatch(
	chunks: SpeechChunk[],
	startIndex: number,
	maxChars = DEFAULT_GEMINI_BATCH_MAX_CHARS
): GeminiBatch | null {
	if (chunks.length === 0 || startIndex < 0 || startIndex >= chunks.length) {
		return null;
	}

	const segments: GeminiBatchSegment[] = [];
	const textParts: string[] = [];
	let charCount = 0;
	let totalWeight = 0;
	let endIndex = startIndex;

	for (let i = startIndex; i < chunks.length; i++) {
		const chunk = chunks[i];
		const prevChunk = i > startIndex ? chunks[i - 1] : null;
		const separator = prevChunk
			? prevChunk.blockIndex !== chunk.blockIndex
				? '\n\n'
				: ' '
			: '';

		const projected = charCount + separator.length + chunk.text.length;
		// Always include at least the starting chunk; stop before exceeding maxChars
		if (i > startIndex && projected > maxChars) {
			break;
		}

		// Natural pause weight between blocks/sentences for accurate timing alignment
		if (prevChunk) {
			totalWeight += prevChunk.blockIndex !== chunk.blockIndex ? 10 : 4;
		}

		const wordSpans = extractWordSpans(chunk.text);
		const wordWeights = wordSpans.map((w) => Math.max(2, w.text.length + 1));
		const segWeight = wordWeights.reduce((sum, w) => sum + w, 0) || 1;
		const weightStart = totalWeight;
		totalWeight += segWeight;

		segments.push({
			chunk,
			wordSpans,
			wordWeights,
			weightStart,
			weightEnd: totalWeight,
		});

		if (separator) textParts.push(separator);
		textParts.push(chunk.text);
		charCount = projected;
		endIndex = i;
	}

	return {
		startChunkIndex: startIndex,
		endChunkIndex: endIndex,
		text: textParts.join(''),
		segments,
		totalWeight: Math.max(1, totalWeight),
	};
}

/**
 * Maps a normalized audio playback progress (0..1) inside a multi-paragraph GeminiBatch
 * to the exact active chunkIndex, DOM blockIndex, and active word highlight offsets.
 */
export function resolveHighlightInBatch(
	batch: GeminiBatch,
	progress01: number
): { chunkIndex: number; highlight: TtsHighlightState } | null {
	if (batch.segments.length === 0) return null;

	const clamped = Math.max(0, Math.min(0.9999, progress01));
	const targetWeight = clamped * batch.totalWeight;

	let activeSeg = batch.segments[batch.segments.length - 1];
	for (const seg of batch.segments) {
		if (targetWeight <= seg.weightEnd) {
			activeSeg = seg;
			break;
		}
	}

	const { chunk, wordSpans, wordWeights, weightStart } = activeSeg;
	let activeWord: WordSpan | undefined = wordSpans[wordSpans.length - 1];

	if (wordSpans.length > 0) {
		let acc = weightStart;
		for (let i = 0; i < wordSpans.length; i++) {
			acc += wordWeights[i];
			if (targetWeight <= acc) {
				activeWord = wordSpans[i];
				break;
			}
		}
	}

	return {
		chunkIndex: chunk.chunkIndex,
		highlight: {
			blockIndex: chunk.blockIndex,
			chunkStartInBlock: chunk.startInBlock,
			chunkEndInBlock: chunk.endInBlock,
			wordStartInBlock: activeWord ? chunk.startInBlock + activeWord.start : -1,
			wordEndInBlock: activeWord ? chunk.startInBlock + activeWord.end : -1,
		},
	};
}

/**
 * Legacy helper: extracts plain speech chunk strings from raw HTML/summary.
 */
export function buildSpeechChunks(
	title: string,
	contentHtml?: string,
	summary?: string
): string[] {
	const blocks: ReadableBlock[] = [];
	let blockIndex = 0;

	const cleanTitle = decodeXmlEntities(title || '').replace(/\s+/g, ' ').trim();
	if (cleanTitle) {
		blocks.push({ blockIndex: blockIndex++, text: cleanTitle });
	}

	const rawBody = (contentHtml && contentHtml.trim()) || (summary && summary.trim()) || '';
	if (rawBody) {
		const withoutNoise = rawBody
			.replace(/<script[\s\S]*?<\/script>/gi, ' ')
			.replace(/<style[\s\S]*?<\/style>/gi, ' ')
			.replace(/<pre[\s\S]*?<\/pre>/gi, ' ');

		const withBreaks = withoutNoise
			.replace(/<br\s*\/?>/gi, '\n')
			.replace(/<\/(p|div|li|h[1-6]|blockquote|tr|section|article|figcaption)>/gi, '\n\n')
			.replace(/<[^>]+>/g, ' ');

		const decoded = decodeXmlEntities(withBreaks);
		const paragraphs = decoded
			.split(/\n{2,}/)
			.map((p) => p.replace(/\s+/g, ' ').trim())
			.filter(Boolean);

		for (const paragraph of paragraphs) {
			blocks.push({ blockIndex: blockIndex++, text: paragraph });
		}
	}

	return buildSpeechChunksFromBlocks(blocks).map((c) => c.text);
}

/**
 * Scores and sorts available system voices so higher-quality natural/neural voices
 * in the user's preferred language appear at the top of the voice picker.
 */
export function rankVoices<T extends VoiceOption>(
	voices: T[],
	preferredLang = 'en'
): T[] {
	const primaryLang = (preferredLang || 'en').toLowerCase().split(/[-_]/)[0];
	const fullPreferred = (preferredLang || 'en').toLowerCase();

	const score = (v: T): number => {
		let s = 0;
		const lang = (v.lang || '').toLowerCase();
		const name = (v.name || '').toLowerCase();

		if (lang === fullPreferred) s += 100;
		else if (lang.startsWith(`${primaryLang}-`) || lang === primaryLang) s += 70;

		for (let i = 0; i < NATURAL_VOICE_KEYWORDS.length; i++) {
			if (name.includes(NATURAL_VOICE_KEYWORDS[i])) {
				s += 40 - Math.min(i, 20);
				break;
			}
		}

		if (v.default) s += 5;
		return s;
	};

	return [...voices].sort((a, b) => {
		const diff = score(b) - score(a);
		if (diff !== 0) return diff;
		return a.name.localeCompare(b.name);
	});
}

export function formatVoiceLabel(voice: VoiceOption): string {
	const lang = voice.lang ? ` (${voice.lang})` : '';
	return `${voice.name}${lang}`;
}

export function isSpeechSynthesisSupported(): boolean {
	return (
		typeof window !== 'undefined' &&
		'speechSynthesis' in window &&
		typeof SpeechSynthesisUtterance !== 'undefined'
	);
}
