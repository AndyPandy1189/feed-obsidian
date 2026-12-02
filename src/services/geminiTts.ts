import { requestUrl } from 'obsidian';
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
}

/**
 * Synthesizes speech via Gemini's generateContent REST API using Obsidian's cross-platform
 * requestUrl (works on Android, iOS, and Desktop with no CORS issues).
 */
export async function synthesizeGeminiSpeech(params: {
	apiKey: string;
	model: string;
	voiceName: string;
	text: string;
}): Promise<SynthesizedAudio> {
	const apiKey = params.apiKey.trim();
	if (!apiKey) {
		throw new Error('Missing Gemini API key. Add it in Settings -> Feed -> Text-to-speech.');
	}

	const model = (params.model || DEFAULT_GEMINI_TTS_MODEL).trim();
	const voiceName = (params.voiceName || DEFAULT_GEMINI_VOICE).trim();
	const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

	const response = await requestUrl({
		url: endpoint,
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'x-goog-api-key': apiKey,
		},
		body: JSON.stringify({
			contents: [
				{
					parts: [{ text: params.text }],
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
		}),
		throw: false,
	});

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

	// If Gemini already returns a container format (wav/mp3/ogg), play directly; otherwise wrap raw PCM as WAV
	if (
		mime.includes('audio/wav') ||
		mime.includes('audio/mpeg') ||
		mime.includes('audio/mp3') ||
		mime.includes('audio/ogg')
	) {
		return { bytes: rawBytes, mimeType: inlineData.mimeType || 'audio/wav' };
	}

	const sampleRate = parseSampleRateFromMime(inlineData.mimeType);
	return {
		bytes: wrapPcmAsWav(rawBytes, sampleRate, 1, 16),
		mimeType: 'audio/wav',
	};
}
