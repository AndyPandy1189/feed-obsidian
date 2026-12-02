import { decodeXmlEntities } from './xmlParser';

export interface VoiceOption {
	voiceURI: string;
	name: string;
	lang: string;
	localService: boolean;
	default: boolean;
}

const MAX_CHUNK_CHARS = 220;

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

function splitIntoSentences(text: string): string[] {
	const cleaned = text.replace(/\s+/g, ' ').trim();
	if (!cleaned) return [];

	// Split at sentence-ending punctuation followed by whitespace (no regex lookbehind for iOS <16.4 compatibility)
	const rawSentences: string[] = [];
	const sentenceEndRegex = /[.!?…]+\s+/g;
	let lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = sentenceEndRegex.exec(cleaned)) !== null) {
		const end = match.index + match[0].length;
		rawSentences.push(cleaned.slice(lastIndex, end).trim());
		lastIndex = end;
	}
	if (lastIndex < cleaned.length) {
		rawSentences.push(cleaned.slice(lastIndex).trim());
	}
	const chunks: string[] = [];

	for (const sentence of rawSentences) {
		const trimmed = sentence.trim();
		if (!trimmed) continue;

		if (trimmed.length <= MAX_CHUNK_CHARS) {
			chunks.push(trimmed);
			continue;
		}

		// Break very long sentences on clauses or word boundaries to avoid browser cutoff bugs
		let remaining = trimmed;
		while (remaining.length > MAX_CHUNK_CHARS) {
			const windowStr = remaining.slice(0, MAX_CHUNK_CHARS);
			let splitAt = Math.max(
				windowStr.lastIndexOf('; '),
				windowStr.lastIndexOf(': '),
				windowStr.lastIndexOf(', ')
			);
			if (splitAt < MAX_CHUNK_CHARS * 0.45) {
				splitAt = windowStr.lastIndexOf(' ');
			}
			if (splitAt < MAX_CHUNK_CHARS * 0.3) {
				splitAt = MAX_CHUNK_CHARS;
			} else {
				splitAt += 1;
			}
			const part = remaining.slice(0, splitAt).trim();
			if (part) chunks.push(part);
			remaining = remaining.slice(splitAt).trim();
		}
		if (remaining) {
			chunks.push(remaining);
		}
	}

	return chunks;
}

/**
 * Extracts natural spoken chunks (title + paragraphs split into <=220 char utterances)
 * from an article so speech synthesis sounds smooth and never hits Chromium's utterance length cutoff.
 */
export function buildSpeechChunks(
	title: string,
	contentHtml?: string,
	summary?: string
): string[] {
	const chunks: string[] = [];
	const cleanTitle = decodeXmlEntities(title || '').replace(/\s+/g, ' ').trim();
	if (cleanTitle) {
		chunks.push(cleanTitle);
	}

	const rawBody = (contentHtml && contentHtml.trim()) || (summary && summary.trim()) || '';
	if (!rawBody) {
		return chunks;
	}

	// Remove script/style/figure captions or raw code blocks that sound noisy when read aloud
	const withoutNoise = rawBody
		.replace(/<script[\s\S]*?<\/script>/gi, ' ')
		.replace(/<style[\s\S]*?<\/style>/gi, ' ')
		.replace(/<pre[\s\S]*?<\/pre>/gi, ' ');

	// Turn block boundaries into double newlines so paragraphs pause naturally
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
		// Avoid repeating the title if the body starts with an identical headline
		if (chunks.length === 1 && paragraph.toLowerCase() === cleanTitle.toLowerCase()) {
			continue;
		}
		chunks.push(...splitIntoSentences(paragraph));
	}

	return chunks;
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
