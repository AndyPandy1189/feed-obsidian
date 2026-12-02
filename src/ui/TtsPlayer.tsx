import * as React from 'react';
import { Notice } from 'obsidian';
import {
	DEFAULT_GEMINI_TTS_MODEL,
	DEFAULT_GEMINI_VOICE,
	formatGeminiVoiceLabel,
	GEMINI_TTS_VOICES,
	synthesizeGeminiSpeech,
} from '../services/geminiTts';
import {
	buildGeminiBatch,
	extractWordSpans,
	formatVoiceLabel,
	GeminiBatch,
	isSpeechSynthesisSupported,
	rankVoices,
	resolveHighlightInBatch,
	resolveWordBounds,
	SpeechChunk,
	TtsHighlightState,
} from '../services/tts';

const STORAGE_KEY_VOICE = 'feed-tts-voice-id';
const STORAGE_KEY_LEGACY_VOICE = 'feed-tts-voice-uri';
const STORAGE_KEY_RATE = 'feed-tts-rate';
const RATE_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];

const GEMINI_PREFIX = 'gemini:';
const SYSTEM_PREFIX = 'system:';

function loadStoredVoiceId(): string {
	try {
		const saved = window.localStorage.getItem(STORAGE_KEY_VOICE);
		if (saved) return saved;
		const legacy = window.localStorage.getItem(STORAGE_KEY_LEGACY_VOICE);
		if (legacy) return `${SYSTEM_PREFIX}${legacy}`;
	} catch {
		// Ignore storage access errors
	}
	return '';
}

function loadStoredRate(): number {
	try {
		const raw = window.localStorage.getItem(STORAGE_KEY_RATE);
		const parsed = raw ? parseFloat(raw) : NaN;
		if (Number.isFinite(parsed) && parsed >= 0.5 && parsed <= 3) {
			return parsed;
		}
	} catch {
		// Ignore storage access errors
	}
	return 1;
}

export interface TtsJumpRequest {
	chunkIndex: number;
	seq: number;
}

interface TtsPlayerProps {
	articleId: string;
	chunks: SpeechChunk[];
	geminiApiKey: string;
	geminiModel: string;
	jumpRequest?: TtsJumpRequest | null;
	autoStart?: boolean;
	onPlayingChange?: (playing: boolean) => void;
	onHighlightChange?: (highlight: TtsHighlightState | null) => void;
	onOpenSettings?: () => void;
	onClose: () => void;
}

export const TtsPlayer: React.FC<TtsPlayerProps> = ({
	articleId,
	chunks,
	geminiApiKey,
	geminiModel,
	jumpRequest = null,
	autoStart = true,
	onPlayingChange,
	onHighlightChange,
	onOpenSettings,
	onClose,
}) => {
	const systemSupported = isSpeechSynthesisSupported();
	const hasGeminiKey = Boolean(geminiApiKey && geminiApiKey.trim().length > 0);
	const effectiveModel = (geminiModel || DEFAULT_GEMINI_TTS_MODEL).trim();

	const [systemVoices, setSystemVoices] = React.useState<SpeechSynthesisVoice[]>([]);
	const [selectedVoiceId, setSelectedVoiceId] = React.useState<string>(loadStoredVoiceId);
	const [rate, setRate] = React.useState<number>(loadStoredRate);
	const [chunkIndex, setChunkIndex] = React.useState<number>(0);
	const [isPlaying, setIsPlaying] = React.useState<boolean>(false);
	const [isLoadingAudio, setIsLoadingAudio] = React.useState<boolean>(false);
	const [statusMessage, setStatusMessage] = React.useState<string>('');

	// Monotonic session token prevents stale callbacks after cancel/skip/voice switch
	const sessionRef = React.useRef<number>(0);
	const fallbackTimersRef = React.useRef<number[]>([]);
	const audioPollIntervalRef = React.useRef<number | null>(null);
	const audioElRef = React.useRef<HTMLAudioElement | null>(null);

	// Track active Gemini multi-paragraph batch so pause/resume and in-batch seeking need zero extra API calls
	const activeBatchRef = React.useRef<{ batch: GeminiBatch; voiceName: string; model: string } | null>(null);

	// Cache of generated Gemini audio Blob URLs for the current article
	const audioUrlCacheRef = React.useRef<Map<string, string>>(new Map());
	const inFlightAudioRef = React.useRef<Map<string, Promise<string>>>(new Map());

	const systemVoicesRef = React.useRef<SpeechSynthesisVoice[]>(systemVoices);
	const voiceIdRef = React.useRef<string>(selectedVoiceId);
	const rateRef = React.useRef<number>(rate);
	const chunksRef = React.useRef<SpeechChunk[]>(chunks);
	const chunkIndexRef = React.useRef<number>(chunkIndex);
	const isPlayingRef = React.useRef<boolean>(isPlaying);
	const geminiKeyRef = React.useRef<string>(geminiApiKey);
	const geminiModelRef = React.useRef<string>(effectiveModel);

	systemVoicesRef.current = systemVoices;
	voiceIdRef.current = selectedVoiceId;
	rateRef.current = rate;
	chunksRef.current = chunks;
	chunkIndexRef.current = chunkIndex;
	isPlayingRef.current = isPlaying;
	geminiKeyRef.current = geminiApiKey;
	geminiModelRef.current = effectiveModel;

	const getAudioEl = React.useCallback((): HTMLAudioElement => {
		if (!audioElRef.current) {
			audioElRef.current = new Audio();
		}
		return audioElRef.current;
	}, []);

	const clearFallbackTimers = React.useCallback(() => {
		for (const id of fallbackTimersRef.current) {
			window.clearTimeout(id);
		}
		fallbackTimersRef.current = [];
		if (audioPollIntervalRef.current !== null) {
			window.clearInterval(audioPollIntervalRef.current);
			audioPollIntervalRef.current = null;
		}
	}, []);

	const revokeAllCachedAudioUrls = React.useCallback(() => {
		for (const url of audioUrlCacheRef.current.values()) {
			try {
				URL.revokeObjectURL(url);
			} catch {
				// Ignore revoke issues
			}
		}
		audioUrlCacheRef.current.clear();
		inFlightAudioRef.current.clear();
	}, []);

	React.useEffect(() => {
		onPlayingChange?.(isPlaying);
	}, [isPlaying, onPlayingChange]);

	// Load and rank system voices on Desktop and iOS
	React.useEffect(() => {
		if (!systemSupported) return;

		const synth = window.speechSynthesis;
		const refreshVoices = () => {
			const raw = synth.getVoices();
			if (!raw || raw.length === 0) return;
			const preferredLang = navigator.language || 'en-US';
			const ranked = rankVoices(raw, preferredLang);
			setSystemVoices(ranked);
		};

		refreshVoices();
		synth.addEventListener?.('voiceschanged', refreshVoices);
		const retryTimer = window.setTimeout(refreshVoices, 250);

		return () => {
			window.clearTimeout(retryTimer);
			synth.removeEventListener?.('voiceschanged', refreshVoices);
		};
	}, [systemSupported]);

	// Keep selectedVoiceId valid whenever available providers or voices change
	React.useEffect(() => {
		setSelectedVoiceId((current) => {
			if (current.startsWith(GEMINI_PREFIX) && hasGeminiKey) {
				const voiceName = current.slice(GEMINI_PREFIX.length);
				if (GEMINI_TTS_VOICES.some((v) => v.name === voiceName)) {
					return current;
				}
			}
			if (current.startsWith(SYSTEM_PREFIX) && systemSupported) {
				const uri = current.slice(SYSTEM_PREFIX.length);
				if (systemVoices.length === 0 || systemVoices.some((v) => v.voiceURI === uri)) {
					return current;
				}
			}

			if (hasGeminiKey) {
				return `${GEMINI_PREFIX}${DEFAULT_GEMINI_VOICE}`;
			}
			if (systemSupported && systemVoices.length > 0) {
				return `${SYSTEM_PREFIX}${systemVoices[0].voiceURI}`;
			}
			return '';
		});
	}, [hasGeminiKey, systemSupported, systemVoices]);

	const cancelAllPlayback = React.useCallback(
		(keepActiveBatch = false) => {
			sessionRef.current += 1;
			clearFallbackTimers();
			setIsLoadingAudio(false);
			setStatusMessage('');

			if (systemSupported) {
				try {
					window.speechSynthesis.cancel();
				} catch {
					// Ignore WebView cancel quirks
				}
			}

			if (audioElRef.current) {
				const el = audioElRef.current;
				el.onended = null;
				el.onerror = null;
				el.ontimeupdate = null;
				try {
					el.pause();
					if (!keepActiveBatch) {
						el.currentTime = 0;
						activeBatchRef.current = null;
					}
				} catch {
					// Ignore audio reset errors
				}
			} else if (!keepActiveBatch) {
				activeBatchRef.current = null;
			}
		},
		[systemSupported, clearFallbackTimers]
	);

	const emitChunkHighlight = React.useCallback(
		(chunk: SpeechChunk, relWordStart: number, relWordEnd: number) => {
			onHighlightChange?.({
				blockIndex: chunk.blockIndex,
				chunkStartInBlock: chunk.startInBlock,
				chunkEndInBlock: chunk.endInBlock,
				wordStartInBlock: relWordStart >= 0 ? chunk.startInBlock + relWordStart : -1,
				wordEndInBlock: relWordEnd > relWordStart ? chunk.startInBlock + relWordEnd : -1,
			});
		},
		[onHighlightChange]
	);

	const getOrFetchGeminiAudioUrl = React.useCallback(
		async (
			text: string,
			voiceName: string,
			sessionToken: number,
			isPrefetch = false
		): Promise<string> => {
			const model = geminiModelRef.current;
			const apiKey = geminiKeyRef.current.trim();
			const cacheKey = `${model}::${voiceName}::${text}`;

			const cached = audioUrlCacheRef.current.get(cacheKey);
			if (cached) return cached;

			const existingPromise = inFlightAudioRef.current.get(cacheKey);
			if (existingPromise) return existingPromise;

			const promise = (async () => {
				const { bytes, mimeType } = await synthesizeGeminiSpeech({
					apiKey,
					model,
					voiceName,
					text,
					onStatus: (msg) => {
						if (!isPrefetch && sessionRef.current === sessionToken) {
							setStatusMessage(msg);
						}
					},
					isCancelled: () => !isPrefetch && sessionRef.current !== sessionToken,
				});
				const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
				const url = URL.createObjectURL(blob);
				audioUrlCacheRef.current.set(cacheKey, url);
				return url;
			})();

			inFlightAudioRef.current.set(cacheKey, promise);
			try {
				return await promise;
			} finally {
				inFlightAudioRef.current.delete(cacheKey);
			}
		},
		[]
	);

	const startBatchHighlightSync = React.useCallback(
		(audio: HTMLAudioElement, batch: GeminiBatch, voiceName: string, mySession: number) => {
			clearFallbackTimers();
			let prefetchedNext = false;

			const syncTick = () => {
				if (sessionRef.current !== mySession) return;
				if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;

				const progress = audio.currentTime / audio.duration;
				const resolved = resolveHighlightInBatch(batch, progress);
				if (resolved) {
					if (resolved.chunkIndex !== chunkIndexRef.current) {
						setChunkIndex(resolved.chunkIndex);
						chunkIndexRef.current = resolved.chunkIndex;
					}
					onHighlightChange?.(resolved.highlight);
				}

				// Delayed prefetch: only fetch the next batch after ~55% of this batch has played
				// (or <=18s remaining) to avoid bursting Gemini RPM rate limits on initial Play.
				const remainingSeconds = (audio.duration - audio.currentTime) / Math.max(0.5, audio.playbackRate || 1);
				if (!prefetchedNext && (progress >= 0.55 || remainingSeconds <= 18)) {
					prefetchedNext = true;
					const nextStart = batch.endChunkIndex + 1;
					const nextBatch = buildGeminiBatch(chunksRef.current, nextStart);
					if (nextBatch) {
						void getOrFetchGeminiAudioUrl(nextBatch.text, voiceName, mySession, true).catch(() => {});
					}
				}
			};

			audio.ontimeupdate = syncTick;
			audioPollIntervalRef.current = window.setInterval(syncTick, 80);
		},
		[clearFallbackTimers, getOrFetchGeminiAudioUrl, onHighlightChange]
	);

	/**
	 * Attempts to seek instantly within the already-loaded Gemini audio batch when the user
	 * skips sentences or clicks another paragraph inside the same batch (zero extra API calls!).
	 */
	const trySeekInsideActiveGeminiBatch = React.useCallback(
		(targetChunkIndex: number, desiredVoiceId: string, desiredRate: number): boolean => {
			if (!desiredVoiceId.startsWith(GEMINI_PREFIX)) return false;
			const active = activeBatchRef.current;
			const audio = audioElRef.current;
			if (!active || !audio || !audio.src || !Number.isFinite(audio.duration) || audio.duration <= 0) {
				return false;
			}
			const voiceName = desiredVoiceId.slice(GEMINI_PREFIX.length);
			if (active.voiceName !== voiceName || active.model !== geminiModelRef.current) {
				return false;
			}

			const seg = active.batch.segments.find((s) => s.chunk.chunkIndex === targetChunkIndex);
			if (!seg) return false;

			const ratio = seg.weightStart / active.batch.totalWeight;
			audio.currentTime = Math.max(0, Math.min(audio.duration - 0.05, ratio * audio.duration));
			audio.playbackRate = desiredRate;
			setChunkIndex(targetChunkIndex);
			chunkIndexRef.current = targetChunkIndex;

			const firstWord = seg.wordSpans[0];
			emitChunkHighlight(seg.chunk, firstWord ? firstWord.start : -1, firstWord ? firstWord.end : -1);

			if (!isPlayingRef.current) {
				setIsPlaying(true);
				isPlayingRef.current = true;
				const mySession = sessionRef.current;
				startBatchHighlightSync(audio, active.batch, voiceName, mySession);
				void audio.play().catch(() => {});
			}
			return true;
		},
		[emitChunkHighlight, startBatchHighlightSync]
	);

	const speakFrom = React.useCallback(
		(startIndex: number, overrideVoiceId?: string, overrideRate?: number) => {
			const list = chunksRef.current;
			if (list.length === 0) {
				new Notice('No readable text found in this article.');
				setIsPlaying(false);
				onHighlightChange?.(null);
				return;
			}

			const chosenVoiceId = overrideVoiceId ?? voiceIdRef.current;
			const activeRate = overrideRate ?? rateRef.current;
			const useGemini =
				chosenVoiceId.startsWith(GEMINI_PREFIX) || (!systemSupported && Boolean(geminiKeyRef.current.trim()));

			if (useGemini && !geminiKeyRef.current.trim()) {
				new Notice('Add a Gemini API key in Feed settings to use Gemini voices.');
				setIsPlaying(false);
				return;
			}

			if (!useGemini && !systemSupported) {
				new Notice('System voices are not available on this device. Add a Gemini API key in Feed settings.');
				setIsPlaying(false);
				return;
			}

			const clampedIndex = Math.max(0, Math.min(startIndex, list.length - 1));

			// Fast path: if jumping within the currently loaded Gemini batch, seek instantly with 0 API calls
			if (useGemini && trySeekInsideActiveGeminiBatch(clampedIndex, chosenVoiceId, activeRate)) {
				return;
			}

			cancelAllPlayback(false);
			const mySession = sessionRef.current;

			setChunkIndex(clampedIndex);
			chunkIndexRef.current = clampedIndex;
			setIsPlaying(true);
			isPlayingRef.current = true;

			if (useGemini) {
				const geminiVoiceName = chosenVoiceId.startsWith(GEMINI_PREFIX)
					? chosenVoiceId.slice(GEMINI_PREFIX.length)
					: DEFAULT_GEMINI_VOICE;

				const playGeminiBatchFrom = async (batchStartIdx: number) => {
					if (sessionRef.current !== mySession) return;
					clearFallbackTimers();

					const currentList = chunksRef.current;
					if (batchStartIdx >= currentList.length) {
						setIsPlaying(false);
						isPlayingRef.current = false;
						setIsLoadingAudio(false);
						setStatusMessage('');
						setChunkIndex(0);
						chunkIndexRef.current = 0;
						activeBatchRef.current = null;
						onHighlightChange?.(null);
						return;
					}

					const batch = buildGeminiBatch(currentList, batchStartIdx);
					if (!batch) {
						setIsPlaying(false);
						isPlayingRef.current = false;
						return;
					}

					const firstSeg = batch.segments[0];
					setChunkIndex(batch.startChunkIndex);
					chunkIndexRef.current = batch.startChunkIndex;
					if (firstSeg) {
						const firstWord = firstSeg.wordSpans[0];
						emitChunkHighlight(
							firstSeg.chunk,
							firstWord ? firstWord.start : -1,
							firstWord ? firstWord.end : -1
						);
					}

					const cacheKey = `${geminiModelRef.current}::${geminiVoiceName}::${batch.text}`;
					if (!audioUrlCacheRef.current.has(cacheKey)) {
						setIsLoadingAudio(true);
						setStatusMessage('Generating Gemini voice audio…');
					}

					let blobUrl: string;
					try {
						blobUrl = await getOrFetchGeminiAudioUrl(batch.text, geminiVoiceName, mySession, false);
					} catch (err) {
						if (sessionRef.current !== mySession) return;
						setIsLoadingAudio(false);
						setStatusMessage('');
						setIsPlaying(false);
						isPlayingRef.current = false;
						const msg = err instanceof Error ? err.message : String(err);
						if (msg !== 'Cancelled') {
							new Notice(msg);
						}
						return;
					}

					if (sessionRef.current !== mySession) return;
					setIsLoadingAudio(false);
					setStatusMessage('');

					const audio = getAudioEl();
					audio.src = blobUrl;
					audio.playbackRate = overrideRate ?? rateRef.current;

					activeBatchRef.current = {
						batch,
						voiceName: geminiVoiceName,
						model: geminiModelRef.current,
					};

					startBatchHighlightSync(audio, batch, geminiVoiceName, mySession);

					audio.onended = () => {
						if (sessionRef.current !== mySession) return;
						clearFallbackTimers();
						activeBatchRef.current = null;
						void playGeminiBatchFrom(batch.endChunkIndex + 1);
					};
					audio.onerror = () => {
						if (sessionRef.current !== mySession) return;
						clearFallbackTimers();
						setIsPlaying(false);
						isPlayingRef.current = false;
						new Notice('Audio playback failed on this device.');
					};

					try {
						await audio.play();
					} catch (err) {
						if (sessionRef.current !== mySession) return;
						clearFallbackTimers();
						setIsPlaying(false);
						isPlayingRef.current = false;
						const msg = err instanceof Error ? err.message : 'Tap Play to start audio playback.';
						new Notice(msg);
					}
				};

				void playGeminiBatchFrom(clampedIndex);
				return;
			}

			// System Voice (Desktop & iOS WebKit)
			const targetSystemUri = chosenVoiceId.startsWith(SYSTEM_PREFIX)
				? chosenVoiceId.slice(SYSTEM_PREFIX.length)
				: '';

			const speakSystemNext = (idx: number) => {
				if (sessionRef.current !== mySession) return;
				clearFallbackTimers();

				const currentList = chunksRef.current;
				if (idx >= currentList.length) {
					setIsPlaying(false);
					isPlayingRef.current = false;
					setChunkIndex(0);
					chunkIndexRef.current = 0;
					onHighlightChange?.(null);
					return;
				}

				const chunk = currentList[idx];
				setChunkIndex(idx);
				chunkIndexRef.current = idx;

				const wordSpans = extractWordSpans(chunk.text);
				const firstWord = wordSpans[0];
				emitChunkHighlight(chunk, firstWord ? firstWord.start : -1, firstWord ? firstWord.end : -1);

				const utterance = new SpeechSynthesisUtterance(chunk.text);
				const matchedVoice = systemVoicesRef.current.find((v) => v.voiceURI === targetSystemUri);
				if (matchedVoice) {
					utterance.voice = matchedVoice;
					utterance.lang = matchedVoice.lang;
				}
				utterance.rate = overrideRate ?? rateRef.current;

				let sawNativeBoundary = false;

				utterance.onstart = () => {
					if (sessionRef.current !== mySession) return;
					if (wordSpans.length <= 1) return;

					const probeTimer = window.setTimeout(() => {
						if (sessionRef.current !== mySession || sawNativeBoundary) return;

						const msPerChar = 60_000 / (165 * 5.2 * Math.max(0.5, utterance.rate));
						let elapsed = 0;
						for (let w = 1; w < wordSpans.length; w++) {
							const prevLen = Math.max(2, wordSpans[w - 1].text.length + 1);
							elapsed += prevLen * msPerChar;
							const span = wordSpans[w];
							const tId = window.setTimeout(() => {
								if (sessionRef.current !== mySession || sawNativeBoundary) return;
								emitChunkHighlight(chunk, span.start, span.end);
							}, Math.max(40, Math.round(elapsed - 240)));
							fallbackTimersRef.current.push(tId);
						}
					}, 320);
					fallbackTimersRef.current.push(probeTimer);
				};

				utterance.onboundary = (event) => {
					if (sessionRef.current !== mySession) return;
					if (event.name && event.name !== 'word') return;
					const bounds = resolveWordBounds(
						chunk.text,
						event.charIndex,
						(event as SpeechSynthesisEvent & { charLength?: number }).charLength
					);
					if (bounds) {
						if (!sawNativeBoundary) {
							sawNativeBoundary = true;
							clearFallbackTimers();
						}
						emitChunkHighlight(chunk, bounds.start, bounds.end);
					}
				};

				utterance.onend = () => {
					if (sessionRef.current !== mySession) return;
					clearFallbackTimers();
					speakSystemNext(idx + 1);
				};

				utterance.onerror = (event) => {
					if (sessionRef.current !== mySession) return;
					clearFallbackTimers();
					const errCode = (event as SpeechSynthesisErrorEvent).error;
					if (errCode === 'canceled' || errCode === 'interrupted') {
						return;
					}
					setIsPlaying(false);
					isPlayingRef.current = false;
					new Notice('Text-to-speech playback failed with this voice. Try another voice.');
				};

				window.speechSynthesis.speak(utterance);
			};

			speakSystemNext(clampedIndex);
		},
		[
			systemSupported,
			trySeekInsideActiveGeminiBatch,
			cancelAllPlayback,
			clearFallbackTimers,
			emitChunkHighlight,
			getOrFetchGeminiAudioUrl,
			getAudioEl,
			startBatchHighlightSync,
			onHighlightChange,
		]
	);

	// Stop and reset when article changes; start immediately on initial mount
	const mountedArticleRef = React.useRef<string | null>(null);
	React.useEffect(() => {
		const isInitialMount = mountedArticleRef.current === null;
		mountedArticleRef.current = articleId;

		cancelAllPlayback(false);
		revokeAllCachedAudioUrls();
		setChunkIndex(0);
		chunkIndexRef.current = 0;
		setIsPlaying(false);
		isPlayingRef.current = false;
		onHighlightChange?.(null);

		const canPlayAnything = hasGeminiKey || systemSupported;
		if (isInitialMount && autoStart && canPlayAnything && chunks.length > 0) {
			let initialVoice = voiceIdRef.current;
			if (!initialVoice) {
				if (hasGeminiKey) {
					initialVoice = `${GEMINI_PREFIX}${DEFAULT_GEMINI_VOICE}`;
				} else if (systemSupported) {
					const syncVoices = rankVoices(window.speechSynthesis.getVoices(), navigator.language || 'en-US');
					if (syncVoices.length > 0) {
						systemVoicesRef.current = syncVoices;
						initialVoice = `${SYSTEM_PREFIX}${syncVoices[0].voiceURI}`;
					}
				}
			}
			speakFrom(0, initialVoice || undefined);
		}
	}, [
		articleId,
		autoStart,
		hasGeminiKey,
		systemSupported,
		chunks.length,
		cancelAllPlayback,
		revokeAllCachedAudioUrls,
		speakFrom,
		onHighlightChange,
	]);

	// Handle click-any-line jump requests from the reader body
	const lastJumpSeqRef = React.useRef<number>(0);
	React.useEffect(() => {
		if (!jumpRequest || jumpRequest.seq === lastJumpSeqRef.current) return;
		lastJumpSeqRef.current = jumpRequest.seq;
		speakFrom(jumpRequest.chunkIndex);
	}, [jumpRequest, speakFrom]);

	// Always stop audio, revoke blob URLs, and clear highlights on close/unmount
	React.useEffect(() => {
		return () => {
			cancelAllPlayback(false);
			revokeAllCachedAudioUrls();
			onPlayingChange?.(false);
			onHighlightChange?.(null);
		};
	}, [cancelAllPlayback, revokeAllCachedAudioUrls, onPlayingChange, onHighlightChange]);

	const handleTogglePlayPause = () => {
		const isGeminiSelected = voiceIdRef.current.startsWith(GEMINI_PREFIX);
		if (isPlaying) {
			if (isGeminiSelected && audioElRef.current && activeBatchRef.current) {
				clearFallbackTimers();
				audioElRef.current.pause();
				setIsPlaying(false);
				isPlayingRef.current = false;
			} else {
				cancelAllPlayback(false);
				setIsPlaying(false);
			}
		} else {
			if (
				isGeminiSelected &&
				audioElRef.current &&
				audioElRef.current.src &&
				activeBatchRef.current &&
				audioElRef.current.currentTime > 0 &&
				!audioElRef.current.ended
			) {
				const audio = audioElRef.current;
				const active = activeBatchRef.current;
				audio.playbackRate = rateRef.current;
				setIsPlaying(true);
				isPlayingRef.current = true;
				startBatchHighlightSync(audio, active.batch, active.voiceName, sessionRef.current);
				void audio.play().catch(() => {
					speakFrom(chunkIndexRef.current);
				});
			} else {
				speakFrom(chunkIndexRef.current);
			}
		}
	};

	const handleSkipPrev = () => {
		const nextIdx = Math.max(0, chunkIndexRef.current - 1);
		if (isPlayingRef.current) {
			speakFrom(nextIdx);
		} else {
			activeBatchRef.current = null;
			setChunkIndex(nextIdx);
			const target = chunks[nextIdx];
			if (target) emitChunkHighlight(target, -1, -1);
		}
	};

	const handleSkipNext = () => {
		const nextIdx = Math.min(chunks.length - 1, chunkIndexRef.current + 1);
		if (isPlayingRef.current) {
			speakFrom(nextIdx);
		} else {
			activeBatchRef.current = null;
			setChunkIndex(nextIdx);
			const target = chunks[nextIdx];
			if (target) emitChunkHighlight(target, -1, -1);
		}
	};

	const handleVoiceChange = (nextVoiceId: string) => {
		setSelectedVoiceId(nextVoiceId);
		voiceIdRef.current = nextVoiceId;
		activeBatchRef.current = null;
		try {
			window.localStorage.setItem(STORAGE_KEY_VOICE, nextVoiceId);
		} catch {
			// Ignore storage errors
		}
		if (isPlayingRef.current) {
			speakFrom(chunkIndexRef.current, nextVoiceId, rateRef.current);
		}
	};

	const handleRateChange = (nextRate: number) => {
		setRate(nextRate);
		rateRef.current = nextRate;
		try {
			window.localStorage.setItem(STORAGE_KEY_RATE, String(nextRate));
		} catch {
			// Ignore storage errors
		}
		if (isPlayingRef.current && voiceIdRef.current.startsWith(GEMINI_PREFIX) && audioElRef.current) {
			audioElRef.current.playbackRate = nextRate;
			return;
		}
		if (isPlayingRef.current) {
			speakFrom(chunkIndexRef.current, voiceIdRef.current, nextRate);
		}
	};

	const handleClose = () => {
		cancelAllPlayback(false);
		setIsPlaying(false);
		onHighlightChange?.(null);
		onClose();
	};

	if (!hasGeminiKey && !systemSupported) {
		return (
			<div className="feed-tts-bar" role="region" aria-label="Text-to-speech setup">
				<div className="feed-tts-row">
					<span className="feed-tts-unsupported">
						System voices are not available on Android WebView. Add a Gemini API key in Feed settings to listen on mobile.
					</span>
					<div className="feed-tts-setup-actions">
						{onOpenSettings && (
							<button
								type="button"
								className="feed-btn-primary feed-btn-sm"
								onClick={onOpenSettings}
							>
								Open Settings
							</button>
						)}
						<button
							type="button"
							className="feed-icon-button feed-tts-close-btn"
							onClick={handleClose}
							title="Close audio player"
							aria-label="Close audio player"
						>
							×
						</button>
					</div>
				</div>
			</div>
		);
	}

	const currentPreview = chunks[chunkIndex]?.text || '';

	return (
		<div className="feed-tts-bar" role="region" aria-label="Article text-to-speech player">
			<div className="feed-tts-row">
				<div className="feed-tts-controls">
					<button
						type="button"
						className="feed-tts-play-btn"
						onClick={handleTogglePlayPause}
						disabled={chunks.length === 0}
						title={isLoadingAudio ? 'Generating audio...' : isPlaying ? 'Pause reading' : 'Play article audio'}
						aria-label={isPlaying ? 'Pause reading' : 'Play article audio'}
					>
						{isLoadingAudio ? <span className="feed-spin">↻</span> : isPlaying ? '❚❚' : '▶'}
					</button>

					<button
						type="button"
						className="feed-icon-button feed-tts-step-btn"
						onClick={handleSkipPrev}
						disabled={chunkIndex <= 0}
						title="Previous sentence"
						aria-label="Previous sentence"
					>
						⏮
					</button>

					<button
						type="button"
						className="feed-icon-button feed-tts-step-btn"
						onClick={handleSkipNext}
						disabled={chunkIndex >= chunks.length - 1}
						title="Next sentence"
						aria-label="Next sentence"
					>
						⏭
					</button>

					<select
						className="feed-tts-rate-select"
						value={String(rate)}
						onChange={(e) => handleRateChange(parseFloat(e.target.value) || 1)}
						title="Playback speed"
						aria-label="Playback speed"
					>
						{RATE_OPTIONS.map((r) => (
							<option key={r} value={String(r)}>
								{r}×
							</option>
						))}
					</select>
				</div>

				<div className="feed-tts-voice-wrap">
					<select
						className="feed-tts-voice-select"
						value={selectedVoiceId}
						onChange={(e) => handleVoiceChange(e.target.value)}
						title="Choose voice"
						aria-label="Choose voice"
					>
						{hasGeminiKey && (
							<optgroup label="Gemini Voices">
								{GEMINI_TTS_VOICES.map((voice) => (
									<option key={voice.name} value={`${GEMINI_PREFIX}${voice.name}`}>
										{formatGeminiVoiceLabel(voice)}
									</option>
								))}
							</optgroup>
						)}

						{systemSupported && (
							<optgroup label="System Voices">
								{systemVoices.length === 0 ? (
									<option value={`${SYSTEM_PREFIX}`}>Default system voice</option>
								) : (
									systemVoices.map((voice) => (
										<option key={voice.voiceURI} value={`${SYSTEM_PREFIX}${voice.voiceURI}`}>
											{formatVoiceLabel(voice)}
										</option>
									))
								)}
							</optgroup>
						)}
					</select>

					<button
						type="button"
						className="feed-icon-button feed-tts-close-btn"
						onClick={handleClose}
						title="Stop and close audio player"
						aria-label="Stop and close audio player"
					>
						×
					</button>
				</div>
			</div>

			{chunks.length > 0 && (
				<div className="feed-tts-progress-row">
					<progress
						className="feed-tts-progress"
						value={Math.min(chunkIndex + 1, chunks.length)}
						max={chunks.length}
					/>
					<span className="feed-tts-counter">
						{Math.min(chunkIndex + 1, chunks.length)} / {chunks.length}
					</span>
					<span className="feed-tts-caption hide-on-mobile" title={statusMessage || currentPreview}>
						{statusMessage
							? statusMessage
							: isPlaying
								? currentPreview
								: 'Click any line in the article to start reading there'}
					</span>
				</div>
			)}
		</div>
	);
};
