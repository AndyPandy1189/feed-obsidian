export interface GeminiVoiceDef {
	name: string;
	tone: string;
}

export const GEMINI_TTS_VOICES: GeminiVoiceDef[] = [
	{ name: 'Kore', tone: 'Firm' },
	{ name: 'Puck', tone: 'Upbeat' },
	{ name: 'Zephyr', tone: 'Bright' },
	{ name: 'Charon', tone: 'Informative' },
	{ name: 'Fenrir', tone: 'Excitable' },
	{ name: 'Aoede', tone: 'Breezy' },
	{ name: 'Leda', tone: 'Youthful' },
	{ name: 'Orus', tone: 'Firm' },
	{ name: 'Callirrhoe', tone: 'Easy-going' },
	{ name: 'Autonoe', tone: 'Bright' },
	{ name: 'Enceladus', tone: 'Breathy' },
	{ name: 'Iapetus', tone: 'Clear' },
	{ name: 'Umbriel', tone: 'Easy-going' },
	{ name: 'Algieba', tone: 'Smooth' },
	{ name: 'Despina', tone: 'Smooth' },
	{ name: 'Erinome', tone: 'Clear' },
	{ name: 'Algenib', tone: 'Gravelly' },
	{ name: 'Rasalgethi', tone: 'Informative' },
	{ name: 'Laomedeia', tone: 'Upbeat' },
	{ name: 'Achernar', tone: 'Soft' },
	{ name: 'Alnilam', tone: 'Firm' },
	{ name: 'Schedar', tone: 'Even' },
	{ name: 'Gacrux', tone: 'Mature' },
	{ name: 'Pulcherrima', tone: 'Forward' },
	{ name: 'Achird', tone: 'Friendly' },
	{ name: 'Zubenelgenubi', tone: 'Casual' },
	{ name: 'Vindemiatrix', tone: 'Gentle' },
	{ name: 'Sadachbia', tone: 'Lively' },
	{ name: 'Sadaltager', tone: 'Knowledgeable' },
	{ name: 'Sulafat', tone: 'Warm' },
];

export const DEFAULT_GEMINI_VOICE = 'Kore';
export const DEFAULT_GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts';

export function formatGeminiVoiceLabel(voice: GeminiVoiceDef): string {
	return `${voice.name} — ${voice.tone} (Gemini)`;
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
	const cleaned = base64.replace(/\s+/g, '');
	if (typeof atob === 'function') {
		const binary = atob(cleaned);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}
		return bytes;
	}
	return Uint8Array.from(Buffer.from(cleaned, 'base64'));
}

export function parseSampleRateFromMime(mimeType?: string): number {
	if (!mimeType) return 24000;
	const match = mimeType.match(/rate=(\d+)/i);
	if (match) {
		const parsed = parseInt(match[1], 10);
		if (Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000) {
			return parsed;
		}
	}
	return 24000;
}

/**
 * Prepends a standard 44-byte RIFF/WAVE header onto raw 16-bit mono little-endian PCM bytes
 * so standard HTML5 <audio> plays Gemini TTS audio cleanly on Android, iOS, and Desktop.
 */
export function wrapPcmAsWav(
	pcmBytes: Uint8Array,
	sampleRate = 24000,
	numChannels = 1,
	bitsPerSample = 16
): Uint8Array {
	const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
	const blockAlign = (numChannels * bitsPerSample) / 8;
	const dataSize = pcmBytes.byteLength;
	const buffer = new ArrayBuffer(44 + dataSize);
	const view = new DataView(buffer);

	const writeAscii = (offset: number, str: string) => {
		for (let i = 0; i < str.length; i++) {
			view.setUint8(offset + i, str.charCodeAt(i));
		}
	};

	writeAscii(0, 'RIFF');
	view.setUint32(4, 36 + dataSize, true);
	writeAscii(8, 'WAVE');
	writeAscii(12, 'fmt ');
	view.setUint32(16, 16, true); // PCM subchunk size
	view.setUint16(20, 1, true); // AudioFormat = 1 (Linear PCM)
	view.setUint16(22, numChannels, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, byteRate, true);
	view.setUint16(32, blockAlign, true);
	view.setUint16(34, bitsPerSample, true);
	writeAscii(36, 'data');
	view.setUint32(40, dataSize, true);

	new Uint8Array(buffer, 44).set(pcmBytes);
	return new Uint8Array(buffer);
}
