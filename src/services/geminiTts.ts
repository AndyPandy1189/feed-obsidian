import { requestUrl } from 'obsidian';
import { analyzePcmSpeechEnvelope, SpeechEnvelopeAnalysis } from './audioAligner';
import {
	decodeBase64ToBytes,
	DEFAULT_GEMINI_TTS_MODEL,
	DEFAULT_GEMINI_VOICE,
	parseSampleRateFromMime,
	wrapPcmAsWav,
} from './geminiVoices';

export {
	DEFAULT_GEMINI_TTS_MODEL,
	DEFAULT_GEMINI_VOICE,
	formatGeminiVoiceLabel,
	GEMINI_TTS_VOICES,
} from './geminiVoices';
export type { GeminiVoiceDef } from './geminiVoices';

export interface SynthesizedAudio {
	bytes: Uint8Array;
	mimeType: string;
	envelope?: SpeechEnvelopeAnalysis;
}

const MAX_RATE_LIMIT_RETRIES = 3;

function sleepMs(ms: number): Promise<void> {
	return new Promise((resolve) => {
		window.setTimeout(resolve, ms);
	});
}

function parseRetryAfterMs(headers?: Record<string, string>): number | null {
	if (!headers) return null;
	const raw = headers['retry-after'] || headers['Retry-After'];
	if (!raw) return null;
	const seconds = parseFloat(raw);
	if (Number.isFinite(seconds) && seconds > 0) {
		return Math.min(30_000, Math.round(seconds * 1000));
	}
	return null;
}

/**
 * Synthesizes speech via Gemini's generateContent REST API using Obsidian's cross-platform
 * requestUrl (works on Android, iOS, and Desktop with no CORS issues).
 * Automatically retries HTTP 429 rate-limit responses with exponential backoff.
 */
export async function synthesizeGeminiSpeech(params: {
	apiKey: string;
	model: string;
	voiceName: string;
	text: string;
	briskPace?: boolean;
	onStatus?: (message: string) => void;
	isCancelled?: () => boolean;
}): Promise<SynthesizedAudio> {
	const apiKey = params.apiKey.trim();
	if (!apiKey) {
		throw new Error('Missing Gemini API key. Add it in Settings -> Feed -> Text-to-speech.');
	}

	const model = (params.model || DEFAULT_GEMINI_TTS_MODEL).trim();
	const voiceName = (params.voiceName || DEFAULT_GEMINI_VOICE).trim();
	const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
	const spokenPrompt = params.briskPace ? `Say briskly: ${params.text}` : params.text;

	const payload = JSON.stringify({
		contents: [
			{
				role: 'user',
				parts: [{ text: spokenPrompt }],
			},
		],
		generationConfig: {
			responseModalities: ['AUDIO'],
			speechConfig: {
				voiceConfig: {
					prebuiltVoiceConfig: {
						voiceName,
					},
				},
			},
		},
	});

	for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
		if (params.isCancelled?.()) {
			throw new Error('Cancelled');
		}

		const response = await requestUrl({
			url: endpoint,
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'x-goog-api-key': apiKey,
			},
			body: payload,
			throw: false,
		});

		if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
			const retryMs = parseRetryAfterMs(response.headers) ?? 3000 * Math.pow(2, attempt);
			const secs = Math.max(1, Math.round(retryMs / 1000));
			params.onStatus?.(`Gemini rate limit hit — retrying in ${secs}s…`);
			await sleepMs(retryMs);
			continue;
		}

		if (response.status >= 400) {
			let detail = `HTTP ${response.status}`;
			try {
				const errJson = response.json as { error?: { message?: string } };
				if (errJson?.error?.message) {
					detail = errJson.error.message;
				}
			} catch {
				// Fall back to HTTP status
			}
			throw new Error(`Gemini TTS error: ${detail}`);
		}

		const json = response.json as {
			candidates?: Array<{
				content?: {
					parts?: Array<{
						inlineData?: {
							mimeType?: string;
							data?: string;
						};
					}>;
				};
			}>;
		};

		const inlineData = json?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
		if (!inlineData?.data) {
			throw new Error('Gemini TTS did not return audio data for this passage.');
		}

		const rawBytes = decodeBase64ToBytes(inlineData.data);
		const mime = (inlineData.mimeType || '').toLowerCase();

		if (
			mime.includes('audio/wav') ||
			mime.includes('audio/mpeg') ||
			mime.includes('audio/mp3') ||
			mime.includes('audio/ogg')
		) {
			return { bytes: rawBytes, mimeType: inlineData.mimeType || 'audio/wav' };
		}

		const sampleRate = parseSampleRateFromMime(inlineData.mimeType);
		const envelope = analyzePcmSpeechEnvelope(rawBytes, sampleRate);
		return {
			bytes: wrapPcmAsWav(rawBytes, sampleRate, 1, 16),
			mimeType: 'audio/wav',
			envelope,
		};
	}

	throw new Error('Gemini TTS rate limit exceeded. Please wait a moment and try again.');
}
