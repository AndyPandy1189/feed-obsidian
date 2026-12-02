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
	extractWordSpans,
	formatVoiceLabel,
	isSpeechSynthesisSupported,
	rankVoices,
	resolveWordBounds,
	SpeechChunk,
	TtsHighlightState,
	WordSpan,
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

function pickWordSpanByProgress(wordSpans: WordSpan[], progress01: number): WordSpan | undefined {
	if (wordSpans.length === 0) return undefined;
	if (wordSpans.length === 1) return wordSpans[0];

	const clamped = Math.max(0, Math.min(0.9999, progress01));
	let totalWeight = 0;
	const weights = wordSpans.map((w) => {
		const weight = Math.max(2, w.text.length + 1);
		totalWeight += weight;
		return weight;
	});

	const target = clamped * totalWeight;
	let acc = 0;
	for (let i = 0; i < wordSpans.length; i++) {
		acc += weights[i];
		if (target <= acc) {
			return wordSpans[i];
		}
	}
	return wordSpans[wordSpans.length - 1];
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

	// Monotonic session token prevents stale callbacks after cancel/skip/voice switch
	const sessionRef = React.useRef<number>(0);
	const fallbackTimersRef = React.useRef<number[]>([]);
	const audioPollIntervalRef = React.useRef<number | null>(null);
	const audioElRef = React.useRef<HTMLAudioElement | null>(null);
	const pausedAudioChunkRef = React.useRef<number>(-1);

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

			// Prefer Gemini if configured (especially on Android where system voices don't exist)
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
		(keepPausedAudio = false) => {
			sessionRef.current += 1;
			clearFallbackTimers();
			setIsLoadingAudio(false);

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
					if (!keepPausedAudio) {
						el.currentTime = 0;
						pausedAudioChunkRef.current = -1;
					}
				} catch {
					// Ignore audio reset errors
				}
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
		async (text: string, voiceName: string): Promise<string> => {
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

				const playGeminiIndex = async (idx: number) => {
					if (sessionRef.current !== mySession) return;
					clearFallbackTimers();

					const currentList = chunksRef.current;
					if (idx >= currentList.length) {
						setIsPlaying(false);
						isPlayingRef.current = false;
						setIsLoadingAudio(false);
						setChunkIndex(0);
						chunkIndexRef.current = 0;
						pausedAudioChunkRef.current = -1;
						onHighlightChange?.(null);
						return;
					}

					const chunk = currentList[idx];
					setChunkIndex(idx);
					chunkIndexRef.current = idx;

					const wordSpans = extractWordSpans(chunk.text);
					const firstWord = wordSpans[0];
					emitChunkHighlight(chunk, firstWord ? firstWord.start : -1, firstWord ? firstWord.end : -1);

					// Prefetch next chunk in parallel once current fetch starts/completes
					const cacheKey = `${geminiModelRef.current}::${geminiVoiceName}::${chunk.text}`;
					if (!audioUrlCacheRef.current.has(cacheKey)) {
						setIsLoadingAudio(true);
					}

					let blobUrl: string;
					try {
						blobUrl = await getOrFetchGeminiAudioUrl(chunk.text, geminiVoiceName);
					} catch (err) {
						if (sessionRef.current !== mySession) return;
						setIsLoadingAudio(false);
						setIsPlaying(false);
						isPlayingRef.current = false;
						const msg = err instanceof Error ? err.message : String(err);
						new Notice(msg);
						return;
					}

					if (sessionRef.current !== mySession) return;
					setIsLoadingAudio(false);

					// Prefetch the very next sentence while this one plays so transitions are seamless
					const nextChunk = currentList[idx + 1];
					if (nextChunk) {
						void getOrFetchGeminiAudioUrl(nextChunk.text, geminiVoiceName).catch(() => {});
					}

					const audio = getAudioEl();
					audio.src = blobUrl;
					audio.playbackRate = overrideRate ?? rateRef.current;

					const syncWordToAudio = () => {
						if (sessionRef.current !== mySession) return;
						if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
						const progress = audio.currentTime / audio.duration;
						const span = pickWordSpanByProgress(wordSpans, progress);
						if (span) {
							emitChunkHighlight(chunk, span.start, span.end);
						}
					};

					audio.ontimeupdate = syncWordToAudio;
					audio.onended = () => {
						if (sessionRef.current !== mySession) return;
						clearFallbackTimers();
						pausedAudioChunkRef.current = -1;
						void playGeminiIndex(idx + 1);
					};
					audio.onerror = () => {
						if (sessionRef.current !== mySession) return;
						clearFallbackTimers();
						setIsPlaying(false);
						isPlayingRef.current = false;
						new Notice('Audio playback failed on this device.');
					};

					audioPollIntervalRef.current = window.setInterval(syncWordToAudio, 80);
					pausedAudioChunkRef.current = idx;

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

				void playGeminiIndex(clampedIndex);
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

				const activeRate = overrideRate ?? rateRef.current;
				const utterance = new SpeechSynthesisUtterance(chunk.text);
				const matchedVoice = systemVoicesRef.current.find((v) => v.voiceURI === targetSystemUri);
				if (matchedVoice) {
					utterance.voice = matchedVoice;
					utterance.lang = matchedVoice.lang;
				}
				utterance.rate = activeRate;

				let sawNativeBoundary = false;

				utterance.onstart = () => {
					if (sessionRef.current !== mySession) return;
					if (wordSpans.length <= 1) return;

					const probeTimer = window.setTimeout(() => {
						if (sessionRef.current !== mySession || sawNativeBoundary) return;

						const msPerChar = 60_000 / (165 * 5.2 * Math.max(0.5, activeRate));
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
			cancelAllPlayback,
			clearFallbackTimers,
			emitChunkHighlight,
			getOrFetchGeminiAudioUrl,
			getAudioEl,
			onHighlightChange,
		]
	);

	// Stop and reset when article changes; start immediately on initial mount (no setTimeout delay for iOS gesture compatibility)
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
			// Resolve initial voice synchronously so initial playback starts without extra timer delay (important on iOS)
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
			if (isGeminiSelected && audioElRef.current && pausedAudioChunkRef.current === chunkIndexRef.current) {
				// Pause Gemini <audio> right at the exact millisecond
				clearFallbackTimers();
				audioElRef.current.pause();
				setIsPlaying(false);
				isPlayingRef.current = false;
			} else {
				cancelAllPlayback(false);
				setIsPlaying(false);
			}
		} else {
			// Resume paused Gemini audio seamlessly from the exact timestamp if same chunk
			if (
				isGeminiSelected &&
				audioElRef.current &&
				audioElRef.current.src &&
				pausedAudioChunkRef.current === chunkIndexRef.current &&
				audioElRef.current.currentTime > 0 &&
				!audioElRef.current.ended
			) {
				const audio = audioElRef.current;
				const chunk = chunksRef.current[chunkIndexRef.current];
				const wordSpans = chunk ? extractWordSpans(chunk.text) : [];
				audio.playbackRate = rateRef.current;
				setIsPlaying(true);
				isPlayingRef.current = true;
				if (chunk) {
					audioPollIntervalRef.current = window.setInterval(() => {
						if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
						const span = pickWordSpanByProgress(wordSpans, audio.currentTime / audio.duration);
						if (span) emitChunkHighlight(chunk, span.start, span.end);
					}, 80);
				}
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
		pausedAudioChunkRef.current = -1;
		if (isPlayingRef.current) {
			speakFrom(nextIdx);
		} else {
			setChunkIndex(nextIdx);
			const target = chunks[nextIdx];
			if (target) emitChunkHighlight(target, -1, -1);
		}
	};

	const handleSkipNext = () => {
		const nextIdx = Math.min(chunks.length - 1, chunkIndexRef.current + 1);
		pausedAudioChunkRef.current = -1;
		if (isPlayingRef.current) {
			speakFrom(nextIdx);
		} else {
			setChunkIndex(nextIdx);
			const target = chunks[nextIdx];
			if (target) emitChunkHighlight(target, -1, -1);
		}
	};

	const handleVoiceChange = (nextVoiceId: string) => {
		setSelectedVoiceId(nextVoiceId);
		voiceIdRef.current = nextVoiceId;
		pausedAudioChunkRef.current = -1;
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
		// Gemini <audio> supports live playbackRate changes without re-fetching!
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

	// Neither Gemini API key nor OS speechSynthesis available (e.g., Android before adding Gemini key)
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
					<span className="feed-tts-caption hide-on-mobile" title={currentPreview}>
						{isLoadingAudio
							? 'Generating Gemini voice audio…'
							: isPlaying
								? currentPreview
								: 'Click any line in the article to start reading there'}
					</span>
				</div>
			)}
		</div>
	);
};
