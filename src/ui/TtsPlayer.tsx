import * as React from 'react';
import { Notice } from 'obsidian';
import {
	alignBatchToDuration,
	alignBatchToEnvelope,
	resolveHighlightAtTime,
	SpeechEnvelopeAnalysis,
	TimedGeminiBatch,
} from '../services/audioAligner';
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
	resolveWordBounds,
	SpeechChunk,
	TtsHighlightState,
} from '../services/tts';
import type { CachedTtsAudioRecord } from '../store/ArticleCache';

const STORAGE_KEY_VOICE = 'feed-tts-voice-id';
const STORAGE_KEY_LEGACY_VOICE = 'feed-tts-voice-uri';
const STORAGE_KEY_RATE = 'feed-tts-rate';
const RATE_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];

const GEMINI_PREFIX = 'gemini:';
const SYSTEM_PREFIX = 'system:';

interface CachedGeminiAudio {
	blobUrl: string;
	envelope?: SpeechEnvelopeAnalysis;
	fromCache?: boolean;
}

function makeGeminiCacheKey(
	model: string,
	voiceName: string,
	briskPace: boolean,
	text: string
): string {
	return `${model}::${voiceName}::${briskPace ? 'brisk' : 'normal'}::${text}`;
}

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
	enableAiVoices?: boolean;
	geminiApiKey: string;
	geminiModel: string;
	geminiBriskPace?: boolean;
	getCachedAudio?: (cacheKey: string) => Promise<CachedTtsAudioRecord | null>;
	putCachedAudio?: (
		record: Omit<CachedTtsAudioRecord, 'byteLength' | 'lastAccessedAt'>
	) => Promise<void>;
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
	enableAiVoices = true,
	geminiApiKey,
	geminiModel,
	geminiBriskPace = true,
	getCachedAudio,
	putCachedAudio,
	jumpRequest = null,
	autoStart = false,
	onPlayingChange,
	onHighlightChange,
	onOpenSettings,
	onClose,
}) => {
	const systemSupported = isSpeechSynthesisSupported();
	const hasGeminiKey = Boolean(geminiApiKey && geminiApiKey.trim().length > 0);
	const geminiEnabled = enableAiVoices && hasGeminiKey;
	const effectiveModel = (geminiModel || DEFAULT_GEMINI_TTS_MODEL).trim();

	const [systemVoices, setSystemVoices] = React.useState<SpeechSynthesisVoice[]>([]);
	const [selectedVoiceId, setSelectedVoiceId] = React.useState<string>(loadStoredVoiceId);
	const [rate, setRate] = React.useState<number>(loadStoredRate);
	const [chunkIndex, setChunkIndex] = React.useState<number>(0);
	const [isPlaying, setIsPlaying] = React.useState<boolean>(false);
	const [isLoadingAudio, setIsLoadingAudio] = React.useState<boolean>(false);
	const [loadingSection, setLoadingSection] = React.useState<number | null>(null);
	const [readySectionCount, setReadySectionCount] = React.useState<number>(0);
	const [statusMessage, setStatusMessage] = React.useState<string>('');

	// Precompute the article's ordered Gemini section plan so we can display loading progress (e.g., section 1 of 4)
	const geminiBatchPlan = React.useMemo((): GeminiBatch[] => {
		const plan: GeminiBatch[] = [];
		let cursor = 0;
		while (cursor < chunks.length) {
			const batch = buildGeminiBatch(chunks, cursor);
			if (!batch) break;
			plan.push(batch);
			cursor = batch.endChunkIndex + 1;
		}
		return plan;
	}, [chunks]);

	// Monotonic session token prevents stale callbacks after cancel/skip/voice switch
	const sessionRef = React.useRef<number>(0);
	const fallbackTimersRef = React.useRef<number[]>([]);
	const rafIdRef = React.useRef<number | null>(null);
	const audioElRef = React.useRef<HTMLAudioElement | null>(null);
	const lastHighlightKeyRef = React.useRef<string>('');

	// Active aligned Gemini batch (with real PCM pause timestamps)
	const activeBatchRef = React.useRef<{
		timed: TimedGeminiBatch;
		voiceName: string;
		model: string;
		briskPace: boolean;
	} | null>(null);

	// Cache of generated Gemini audio Blob URLs + PCM envelopes for the current article
	const audioCacheRef = React.useRef<Map<string, CachedGeminiAudio>>(new Map());
	const inFlightAudioRef = React.useRef<Map<string, Promise<CachedGeminiAudio>>>(new Map());
	const readyKeysRef = React.useRef<Set<string>>(new Set());

	const articleIdRef = React.useRef<string>(articleId);
	const systemVoicesRef = React.useRef<SpeechSynthesisVoice[]>(systemVoices);
	const voiceIdRef = React.useRef<string>(selectedVoiceId);
	const rateRef = React.useRef<number>(rate);
	const chunksRef = React.useRef<SpeechChunk[]>(chunks);
	const geminiBatchPlanRef = React.useRef<GeminiBatch[]>(geminiBatchPlan);
	const chunkIndexRef = React.useRef<number>(chunkIndex);
	const isPlayingRef = React.useRef<boolean>(isPlaying);
	const geminiEnabledRef = React.useRef<boolean>(geminiEnabled);
	const geminiKeyRef = React.useRef<string>(geminiApiKey);
	const geminiModelRef = React.useRef<string>(effectiveModel);
	const geminiBriskPaceRef = React.useRef<boolean>(geminiBriskPace);
	const getCachedAudioRef = React.useRef(getCachedAudio);
	const putCachedAudioRef = React.useRef(putCachedAudio);

	articleIdRef.current = articleId;
	systemVoicesRef.current = systemVoices;
	voiceIdRef.current = selectedVoiceId;
	rateRef.current = rate;
	chunksRef.current = chunks;
	geminiBatchPlanRef.current = geminiBatchPlan;
	chunkIndexRef.current = chunkIndex;
	isPlayingRef.current = isPlaying;
	geminiEnabledRef.current = geminiEnabled;
	geminiKeyRef.current = geminiApiKey;
	geminiModelRef.current = effectiveModel;
	geminiBriskPaceRef.current = geminiBriskPace;
	getCachedAudioRef.current = getCachedAudio;
	putCachedAudioRef.current = putCachedAudio;

	const getAudioEl = React.useCallback((): HTMLAudioElement => {
		if (!audioElRef.current) {
			audioElRef.current = new Audio();
		}
		return audioElRef.current;
	}, []);

	const clearSyncTimers = React.useCallback(() => {
		for (const id of fallbackTimersRef.current) {
			window.clearTimeout(id);
		}
		fallbackTimersRef.current = [];
		if (rafIdRef.current !== null) {
			window.cancelAnimationFrame(rafIdRef.current);
			rafIdRef.current = null;
		}
	}, []);

	const revokeAllCachedAudioUrls = React.useCallback(() => {
		for (const entry of audioCacheRef.current.values()) {
			try {
				URL.revokeObjectURL(entry.blobUrl);
			} catch {
				// Ignore revoke issues
			}
		}
		audioCacheRef.current.clear();
		inFlightAudioRef.current.clear();
		readyKeysRef.current.clear();
		setReadySectionCount(0);
	}, []);

	const refreshReadySectionCount = React.useCallback((voiceName: string) => {
		const plan = geminiBatchPlanRef.current;
		const model = geminiModelRef.current;
		const brisk = geminiBriskPaceRef.current;
		let count = 0;
		for (const batch of plan) {
			const key = makeGeminiCacheKey(model, voiceName, brisk, batch.text);
			if (audioCacheRef.current.has(key) || readyKeysRef.current.has(key)) {
				count += 1;
			}
		}
		setReadySectionCount(count);
	}, []);

	const emitHighlightIfChanged = React.useCallback(
		(next: TtsHighlightState | null) => {
			const key = next
				? `${next.blockIndex}:${next.wordStartInBlock}:${next.wordEndInBlock}`
				: 'null';
			if (key === lastHighlightKeyRef.current) return;
			lastHighlightKeyRef.current = key;
			onHighlightChange?.(next);
		},
		[onHighlightChange]
	);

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
			if (current.startsWith(GEMINI_PREFIX) && geminiEnabled) {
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

			if (geminiEnabled) {
				return `${GEMINI_PREFIX}${DEFAULT_GEMINI_VOICE}`;
			}
			if (systemSupported && systemVoices.length > 0) {
				return `${SYSTEM_PREFIX}${systemVoices[0].voiceURI}`;
			}
			return '';
		});
	}, [geminiEnabled, systemSupported, systemVoices]);

	// Passively check how many Gemini sections for this article+voice are already cached locally (zero API calls)
	React.useEffect(() => {
		if (!geminiEnabled || !selectedVoiceId.startsWith(GEMINI_PREFIX) || geminiBatchPlan.length === 0) {
			setReadySectionCount(0);
			return;
		}
		const voiceName = selectedVoiceId.slice(GEMINI_PREFIX.length);
		const model = effectiveModel;
		const brisk = geminiBriskPace;
		let cancelled = false;

		const checkLocalCache = async () => {
			let ready = 0;
			const getter = getCachedAudioRef.current;
			for (const batch of geminiBatchPlan) {
				if (cancelled) return;
				const key = makeGeminiCacheKey(model, voiceName, brisk, batch.text);
				if (audioCacheRef.current.has(key) || readyKeysRef.current.has(key)) {
					ready += 1;
					continue;
				}
				if (getter) {
					try {
						const record = await getter(key);
						if (cancelled) return;
						if (record && record.bytes && record.bytes.byteLength > 0) {
							readyKeysRef.current.add(key);
							ready += 1;
						}
					} catch {
						// Ignore cache read failures
					}
				}
			}
			if (!cancelled) {
				setReadySectionCount(ready);
			}
		};

		void checkLocalCache();
		return () => {
			cancelled = true;
		};
	}, [articleId, geminiEnabled, selectedVoiceId, effectiveModel, geminiBriskPace, geminiBatchPlan]);

	const cancelAllPlayback = React.useCallback(
		(keepActiveBatch = false) => {
			sessionRef.current += 1;
			clearSyncTimers();
			setIsLoadingAudio(false);
			setLoadingSection(null);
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
				el.onloadedmetadata = null;
				el.onplay = null;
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
		[systemSupported, clearSyncTimers]
	);

	const emitChunkHighlight = React.useCallback(
		(chunk: SpeechChunk, relWordStart: number, relWordEnd: number) => {
			emitHighlightIfChanged({
				blockIndex: chunk.blockIndex,
				chunkStartInBlock: chunk.startInBlock,
				chunkEndInBlock: chunk.endInBlock,
				wordStartInBlock: relWordStart >= 0 ? chunk.startInBlock + relWordStart : -1,
				wordEndInBlock: relWordEnd > relWordStart ? chunk.startInBlock + relWordEnd : -1,
			});
		},
		[emitHighlightIfChanged]
	);

	const getOrFetchGeminiAudio = React.useCallback(
		async (
			text: string,
			voiceName: string,
			sessionToken: number,
			isPrefetch = false
		): Promise<CachedGeminiAudio> => {
			const model = geminiModelRef.current;
			const apiKey = geminiKeyRef.current.trim();
			const briskPace = geminiBriskPaceRef.current;
			const cacheKey = makeGeminiCacheKey(model, voiceName, briskPace, text);

			const cached = audioCacheRef.current.get(cacheKey);
			if (cached) return { ...cached, fromCache: true };

			const existingPromise = inFlightAudioRef.current.get(cacheKey);
			if (existingPromise) return existingPromise;

			const promise = (async (): Promise<CachedGeminiAudio> => {
				// 1. Check persistent local IndexedDB cache first ($0 cost, instant replay)
				if (getCachedAudioRef.current) {
					try {
						const persisted = await getCachedAudioRef.current(cacheKey);
						if (persisted && persisted.bytes && persisted.bytes.byteLength > 0) {
							const blob = new Blob([persisted.bytes], { type: persisted.mimeType || 'audio/wav' });
							const entry: CachedGeminiAudio = {
								blobUrl: URL.createObjectURL(blob),
								envelope: persisted.envelope,
								fromCache: true,
							};
							audioCacheRef.current.set(cacheKey, entry);
							readyKeysRef.current.add(cacheKey);
							refreshReadySectionCount(voiceName);
							return entry;
						}
					} catch {
						// Fall through to network synthesis on cache read errors
					}
				}

				// 2. Synthesize via Gemini TTS API and save to local IndexedDB cache
				const { bytes, mimeType, envelope } = await synthesizeGeminiSpeech({
					apiKey,
					model,
					voiceName,
					text,
					briskPace,
					onStatus: (msg) => {
						if (!isPrefetch && sessionRef.current === sessionToken) {
							setStatusMessage(msg);
						}
					},
					isCancelled: () => !isPrefetch && sessionRef.current !== sessionToken,
				});
				const audioBuffer = bytes.buffer.slice(
					bytes.byteOffset,
					bytes.byteOffset + bytes.byteLength
				) as ArrayBuffer;
				const blob = new Blob([audioBuffer], { type: mimeType });
				const entry: CachedGeminiAudio = {
					blobUrl: URL.createObjectURL(blob),
					envelope,
					fromCache: false,
				};
				audioCacheRef.current.set(cacheKey, entry);
				readyKeysRef.current.add(cacheKey);
				refreshReadySectionCount(voiceName);

				if (putCachedAudioRef.current) {
					void putCachedAudioRef
						.current({
							cacheKey,
							articleId: articleIdRef.current,
							bytes: audioBuffer,
							mimeType,
							envelope,
						})
						.catch(() => {});
				}

				return entry;
			})();

			inFlightAudioRef.current.set(cacheKey, promise);
			try {
				return await promise;
			} finally {
				inFlightAudioRef.current.delete(cacheKey);
			}
		},
		[refreshReadySectionCount]
	);

	/**
	 * Frame-accurate (requestAnimationFrame) highlight sync against PCM-anchored segment timestamps.
	 * Uses media seconds (audio.currentTime) directly, staying tightly locked at 0.75x through 2x.
	 */
	const startTimedBatchSyncLoop = React.useCallback(
		(audio: HTMLAudioElement, timed: TimedGeminiBatch, voiceName: string, mySession: number) => {
			clearSyncTimers();
			let prefetchedNext = false;

			const tick = () => {
				if (sessionRef.current !== mySession) return;

				const currentSec = audio.currentTime;
				const durationSec =
					Number.isFinite(audio.duration) && audio.duration > 0
						? audio.duration
						: timed.durationSec;

				// If we had to fall back to duration-only alignment (no PCM envelope), scale cleanly once duration loads
				const effectiveTimed =
					timed.segments.length > 0
						? timed
						: durationSec > 0
							? alignBatchToDuration(timed.batch, durationSec)
							: timed;

				const resolved = resolveHighlightAtTime(effectiveTimed, currentSec);
				if (resolved) {
					if (resolved.chunkIndex !== chunkIndexRef.current) {
						setChunkIndex(resolved.chunkIndex);
						chunkIndexRef.current = resolved.chunkIndex;
					}
					emitHighlightIfChanged(resolved.highlight);
				}

				if (durationSec > 0) {
					const progress = currentSec / durationSec;
					const remainingRealSec = (durationSec - currentSec) / Math.max(0.5, audio.playbackRate || 1);
					if (!prefetchedNext && (progress >= 0.8 || remainingRealSec <= 10)) {
						prefetchedNext = true;
						const nextStart = timed.batch.endChunkIndex + 1;
						const nextBatch = buildGeminiBatch(chunksRef.current, nextStart);
						if (nextBatch) {
							void getOrFetchGeminiAudio(nextBatch.text, voiceName, mySession, true).catch(() => {});
						}
					}
				}

				if (!audio.paused && !audio.ended) {
					rafIdRef.current = window.requestAnimationFrame(tick);
				} else {
					rafIdRef.current = null;
				}
			};

			audio.ontimeupdate = () => {
				if (sessionRef.current !== mySession) return;
				if (rafIdRef.current === null && !audio.paused && !audio.ended) {
					rafIdRef.current = window.requestAnimationFrame(tick);
				}
			};
			rafIdRef.current = window.requestAnimationFrame(tick);
		},
		[clearSyncTimers, emitHighlightIfChanged, getOrFetchGeminiAudio]
	);

	/**
	 * Seeks instantly to the exact PCM-aligned startSec when jumping within the loaded Gemini batch.
	 */
	const trySeekInsideActiveGeminiBatch = React.useCallback(
		(targetChunkIndex: number, desiredVoiceId: string, desiredRate: number): boolean => {
			if (!geminiEnabledRef.current || !desiredVoiceId.startsWith(GEMINI_PREFIX)) return false;
			const active = activeBatchRef.current;
			const audio = audioElRef.current;
			if (!active || !audio || !audio.src) {
				return false;
			}
			const voiceName = desiredVoiceId.slice(GEMINI_PREFIX.length);
			if (
				active.voiceName !== voiceName ||
				active.model !== geminiModelRef.current ||
				active.briskPace !== geminiBriskPaceRef.current
			) {
				return false;
			}

			const seg = active.timed.segments.find((s) => s.chunk.chunkIndex === targetChunkIndex);
			if (!seg) return false;

			const maxSeek =
				Number.isFinite(audio.duration) && audio.duration > 0
					? Math.max(0, audio.duration - 0.05)
					: active.timed.durationSec;
			audio.currentTime = Math.max(0, Math.min(maxSeek, seg.startSec));
			audio.playbackRate = desiredRate;
			setChunkIndex(targetChunkIndex);
			chunkIndexRef.current = targetChunkIndex;

			const firstWord = seg.words[0];
			emitChunkHighlight(seg.chunk, firstWord ? firstWord.start : -1, firstWord ? firstWord.end : -1);

			if (!isPlayingRef.current) {
				setIsPlaying(true);
				isPlayingRef.current = true;
				const mySession = sessionRef.current;
				void audio
					.play()
					.then(() => {
						if (sessionRef.current === mySession) {
							audio.playbackRate = rateRef.current;
							startTimedBatchSyncLoop(audio, active.timed, voiceName, mySession);
						}
					})
					.catch(() => {});
			}
			return true;
		},
		[emitChunkHighlight, startTimedBatchSyncLoop]
	);

	const speakFrom = React.useCallback(
		(startIndex: number, overrideVoiceId?: string, overrideRate?: number) => {
			const list = chunksRef.current;
			if (list.length === 0) {
				new Notice('No readable text found in this article.');
				setIsPlaying(false);
				emitHighlightIfChanged(null);
				return;
			}

			const chosenVoiceId = overrideVoiceId ?? voiceIdRef.current;
			const activeRate = overrideRate ?? rateRef.current;
			const useGemini =
				geminiEnabledRef.current &&
				(chosenVoiceId.startsWith(GEMINI_PREFIX) || !systemSupported);

			if (chosenVoiceId.startsWith(GEMINI_PREFIX) && !geminiEnabledRef.current && !systemSupported) {
				new Notice('Enable AI voices and add a Gemini API key in Feed settings to listen on this device.');
				setIsPlaying(false);
				return;
			}

			if (useGemini && !geminiKeyRef.current.trim()) {
				new Notice('Add a Gemini API key in Feed settings to use Gemini voices.');
				setIsPlaying(false);
				return;
			}

			if (!useGemini && !systemSupported) {
				new Notice('System voices are not available on this device. Enable AI voices in Feed settings.');
				setIsPlaying(false);
				return;
			}

			const clampedIndex = Math.max(0, Math.min(startIndex, list.length - 1));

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
					clearSyncTimers();

					const currentList = chunksRef.current;
					if (batchStartIdx >= currentList.length) {
						setIsPlaying(false);
						isPlayingRef.current = false;
						setIsLoadingAudio(false);
						setStatusMessage('');
						setChunkIndex(0);
						chunkIndexRef.current = 0;
						activeBatchRef.current = null;
						emitHighlightIfChanged(null);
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

					const cacheKey = makeGeminiCacheKey(
						geminiModelRef.current,
						geminiVoiceName,
						geminiBriskPaceRef.current,
						batch.text
					);
					const plan = geminiBatchPlanRef.current;
					const totalSections = Math.max(1, plan.length);
					const matchedSectionIdx = plan.findIndex(
						(b) => batchStartIdx >= b.startChunkIndex && batchStartIdx <= b.endChunkIndex
					);
					const sectionNum = matchedSectionIdx >= 0 ? matchedSectionIdx + 1 : 1;

					if (!audioCacheRef.current.has(cacheKey) && !readyKeysRef.current.has(cacheKey)) {
						setIsLoadingAudio(true);
						setLoadingSection(sectionNum);
						setStatusMessage(
							totalSections > 1
								? `Loading section ${sectionNum} of ${totalSections}…`
								: 'Loading article audio…'
						);
					}

					let cachedAudio: CachedGeminiAudio;
					try {
						cachedAudio = await getOrFetchGeminiAudio(batch.text, geminiVoiceName, mySession, false);
					} catch (err) {
						if (sessionRef.current !== mySession) return;
						setIsLoadingAudio(false);
						setLoadingSection(null);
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
					setLoadingSection(null);
					setStatusMessage('');

					const timed = cachedAudio.envelope
						? alignBatchToEnvelope(batch, cachedAudio.envelope)
						: alignBatchToDuration(batch, 0);

					const audio = getAudioEl();
					const applyRate = () => {
						audio.playbackRate = overrideRate ?? rateRef.current;
					};

					audio.src = cachedAudio.blobUrl;
					applyRate();
					audio.onloadedmetadata = () => {
						if (sessionRef.current !== mySession) return;
						applyRate();
						// If envelope was missing (e.g. non-PCM container), build fallback timing from loaded duration
						if (!cachedAudio.envelope && Number.isFinite(audio.duration) && audio.duration > 0) {
							const fallbackTimed = alignBatchToDuration(batch, audio.duration);
							activeBatchRef.current = {
								timed: fallbackTimed,
								voiceName: geminiVoiceName,
								model: geminiModelRef.current,
								briskPace: geminiBriskPaceRef.current,
							};
							startTimedBatchSyncLoop(audio, fallbackTimed, geminiVoiceName, mySession);
						}
					};
					audio.onplay = () => {
						if (sessionRef.current !== mySession) return;
						applyRate();
					};

					activeBatchRef.current = {
						timed,
						voiceName: geminiVoiceName,
						model: geminiModelRef.current,
						briskPace: geminiBriskPaceRef.current,
					};

					audio.onended = () => {
						if (sessionRef.current !== mySession) return;
						clearSyncTimers();
						activeBatchRef.current = null;
						void playGeminiBatchFrom(batch.endChunkIndex + 1);
					};
					audio.onerror = () => {
						if (sessionRef.current !== mySession) return;
						clearSyncTimers();
						setIsPlaying(false);
						isPlayingRef.current = false;
						new Notice('Audio playback failed on this device.');
					};

					try {
						await audio.play();
						if (sessionRef.current !== mySession) return;
						applyRate();
						const currentTimed = activeBatchRef.current?.timed || timed;
						startTimedBatchSyncLoop(audio, currentTimed, geminiVoiceName, mySession);
					} catch (err) {
						if (sessionRef.current !== mySession) return;
						clearSyncTimers();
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
				clearSyncTimers();

				const currentList = chunksRef.current;
				if (idx >= currentList.length) {
					setIsPlaying(false);
					isPlayingRef.current = false;
					setChunkIndex(0);
					chunkIndexRef.current = 0;
					emitHighlightIfChanged(null);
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
							clearSyncTimers();
						}
						emitChunkHighlight(chunk, bounds.start, bounds.end);
					}
				};

				utterance.onend = () => {
					if (sessionRef.current !== mySession) return;
					clearSyncTimers();
					speakSystemNext(idx + 1);
				};

				utterance.onerror = (event) => {
					if (sessionRef.current !== mySession) return;
					clearSyncTimers();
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
			clearSyncTimers,
			emitChunkHighlight,
			emitHighlightIfChanged,
			getOrFetchGeminiAudio,
			getAudioEl,
			startTimedBatchSyncLoop,
		]
	);

	// Stop and reset when article changes; only auto-start if explicitly requested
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
		emitHighlightIfChanged(null);

		const canPlayAnything = geminiEnabled || systemSupported;
		if (isInitialMount && autoStart && canPlayAnything && chunks.length > 0) {
			let initialVoice = voiceIdRef.current;
			if (!initialVoice) {
				if (geminiEnabled) {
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
		geminiEnabled,
		systemSupported,
		chunks.length,
		cancelAllPlayback,
		revokeAllCachedAudioUrls,
		speakFrom,
		emitHighlightIfChanged,
	]);

	// Stop Gemini playback cleanly if AI voices are turned off in settings
	React.useEffect(() => {
		if (!geminiEnabled && isPlayingRef.current && voiceIdRef.current.startsWith(GEMINI_PREFIX)) {
			cancelAllPlayback(false);
			setIsPlaying(false);
			isPlayingRef.current = false;
		}
	}, [geminiEnabled, cancelAllPlayback]);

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
			emitHighlightIfChanged(null);
		};
	}, [cancelAllPlayback, revokeAllCachedAudioUrls, onPlayingChange, emitHighlightIfChanged]);

	const handleTogglePlayPause = () => {
		const isGeminiSelected = geminiEnabledRef.current && voiceIdRef.current.startsWith(GEMINI_PREFIX);
		if (isPlaying) {
			if (isGeminiSelected && audioElRef.current && activeBatchRef.current) {
				clearSyncTimers();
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
				const mySession = sessionRef.current;
				audio.playbackRate = rateRef.current;
				setIsPlaying(true);
				isPlayingRef.current = true;
				void audio
					.play()
					.then(() => {
						if (sessionRef.current === mySession) {
							audio.playbackRate = rateRef.current;
							startTimedBatchSyncLoop(audio, active.timed, active.voiceName, mySession);
						}
					})
					.catch(() => {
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
		if (
			isPlayingRef.current &&
			geminiEnabledRef.current &&
			voiceIdRef.current.startsWith(GEMINI_PREFIX) &&
			audioElRef.current
		) {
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
		emitHighlightIfChanged(null);
		onClose();
	};

	if (!geminiEnabled && !systemSupported) {
		return (
			<div className="feed-tts-bar" role="region" aria-label="Text-to-speech setup">
				<div className="feed-tts-row">
					<span className="feed-tts-unsupported">
						{!enableAiVoices
							? 'System voices are not available on this device, and AI voices are turned off in Feed settings.'
							: 'System voices are not available on Android WebView. Add a Gemini API key in Feed settings to listen on mobile.'}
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

	const isGeminiSelected = geminiEnabled && selectedVoiceId.startsWith(GEMINI_PREFIX);
	const totalSections = Math.max(1, geminiBatchPlan.length);
	const currentPreview = chunks[chunkIndex]?.text || '';
	const allSectionsReady = isGeminiSelected && readySectionCount >= totalSections;
	const readyIdleMessage = isGeminiSelected
		? allSectionsReady
			? `Ready · ${totalSections === 1 ? 'cached locally' : `${totalSections}/${totalSections} sections cached`} · Press Play`
			: readySectionCount > 0
				? `Ready · ${readySectionCount}/${totalSections} sections cached · Press Play`
				: `Ready · ${totalSections} section${totalSections === 1 ? '' : 's'} · Press Play to load audio`
		: 'Press Play or click any line to start listening';

	const captionText = statusMessage
		? statusMessage
		: isPlaying
			? currentPreview
			: readyIdleMessage;
	const showCaptionOnMobile = Boolean(isLoadingAudio || statusMessage || !isPlaying);

	return (
		<div className="feed-tts-bar" role="region" aria-label="Article text-to-speech player">
			<div className="feed-tts-row">
				<div className="feed-tts-controls">
					<button
						type="button"
						className="feed-tts-play-btn"
						onClick={handleTogglePlayPause}
						disabled={chunks.length === 0}
						title={
							isLoadingAudio
								? statusMessage || 'Loading audio...'
								: isPlaying
									? 'Pause reading'
									: 'Play article audio'
						}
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
						{geminiEnabled && (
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
					{isLoadingAudio ? (
						<div
							className="feed-tts-loading-bar"
							role="progressbar"
							aria-label={statusMessage || 'Loading article audio'}
						/>
					) : (
						<progress
							className="feed-tts-progress"
							value={Math.min(chunkIndex + 1, chunks.length)}
							max={chunks.length}
						/>
					)}
					<span className="feed-tts-counter">
						{isLoadingAudio && isGeminiSelected && totalSections > 1
							? `Sec ${loadingSection ?? 1}/${totalSections}`
							: `${Math.min(chunkIndex + 1, chunks.length)} / ${chunks.length}`}
					</span>
					{isGeminiSelected && readySectionCount > 0 && !isLoadingAudio && (
						<span
							className={`feed-tts-cache-badge ${allSectionsReady ? 'is-complete' : ''}`}
							title="Sections loaded or cached locally on this device"
						>
							{allSectionsReady
								? totalSections === 1
									? 'Cached'
									: `${totalSections}/${totalSections} cached`
								: `${readySectionCount}/${totalSections} loaded`}
						</span>
					)}
					<span
						className={`feed-tts-caption ${isLoadingAudio || statusMessage ? 'is-status' : ''} ${
							showCaptionOnMobile ? 'is-mobile-visible' : 'hide-on-mobile'
						}`}
						title={captionText}
					>
						{captionText}
					</span>
				</div>
			)}
		</div>
	);
};
