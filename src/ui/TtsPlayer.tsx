import * as React from 'react';
import { Notice } from 'obsidian';
import {
	extractWordSpans,
	formatVoiceLabel,
	isSpeechSynthesisSupported,
	rankVoices,
	resolveWordBounds,
	SpeechChunk,
	TtsHighlightState,
} from '../services/tts';

const STORAGE_KEY_VOICE = 'feed-tts-voice-uri';
const STORAGE_KEY_RATE = 'feed-tts-rate';
const RATE_OPTIONS = [0.75, 1, 1.25, 1.5, 1.75, 2];

function loadStoredVoiceUri(): string {
	try {
		return window.localStorage.getItem(STORAGE_KEY_VOICE) || '';
	} catch {
		return '';
	}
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
	jumpRequest?: TtsJumpRequest | null;
	autoStart?: boolean;
	onPlayingChange?: (playing: boolean) => void;
	onHighlightChange?: (highlight: TtsHighlightState | null) => void;
	onClose: () => void;
}

export const TtsPlayer: React.FC<TtsPlayerProps> = ({
	articleId,
	chunks,
	jumpRequest = null,
	autoStart = true,
	onPlayingChange,
	onHighlightChange,
	onClose,
}) => {
	const supported = isSpeechSynthesisSupported();

	const [voices, setVoices] = React.useState<SpeechSynthesisVoice[]>([]);
	const [selectedVoiceUri, setSelectedVoiceUri] = React.useState<string>(loadStoredVoiceUri);
	const [rate, setRate] = React.useState<number>(loadStoredRate);
	const [chunkIndex, setChunkIndex] = React.useState<number>(0);
	const [isPlaying, setIsPlaying] = React.useState<boolean>(false);

	// Monotonic session token prevents stale onend/onboundary callbacks after cancel/skip/voice switch
	const sessionRef = React.useRef<number>(0);
	const fallbackTimersRef = React.useRef<number[]>([]);
	const voicesRef = React.useRef<SpeechSynthesisVoice[]>(voices);
	const voiceUriRef = React.useRef<string>(selectedVoiceUri);
	const rateRef = React.useRef<number>(rate);
	const chunksRef = React.useRef<SpeechChunk[]>(chunks);
	const chunkIndexRef = React.useRef<number>(chunkIndex);
	const isPlayingRef = React.useRef<boolean>(isPlaying);

	voicesRef.current = voices;
	voiceUriRef.current = selectedVoiceUri;
	rateRef.current = rate;
	chunksRef.current = chunks;
	chunkIndexRef.current = chunkIndex;
	isPlayingRef.current = isPlaying;

	const clearFallbackTimers = React.useCallback(() => {
		for (const id of fallbackTimersRef.current) {
			window.clearTimeout(id);
		}
		fallbackTimersRef.current = [];
	}, []);

	React.useEffect(() => {
		onPlayingChange?.(isPlaying);
	}, [isPlaying, onPlayingChange]);

	// Load and rank system voices (handles async voiceschanged event in Chromium/Electron)
	React.useEffect(() => {
		if (!supported) return;

		const synth = window.speechSynthesis;
		const refreshVoices = () => {
			const raw = synth.getVoices();
			if (!raw || raw.length === 0) return;
			const preferredLang = navigator.language || 'en-US';
			const ranked = rankVoices(raw, preferredLang);
			setVoices(ranked);

			setSelectedVoiceUri((currentUri) => {
				if (currentUri && ranked.some((v) => v.voiceURI === currentUri)) {
					return currentUri;
				}
				return ranked[0]?.voiceURI || '';
			});
		};

		refreshVoices();
		synth.addEventListener?.('voiceschanged', refreshVoices);
		const retryTimer = window.setTimeout(refreshVoices, 250);

		return () => {
			window.clearTimeout(retryTimer);
			synth.removeEventListener?.('voiceschanged', refreshVoices);
		};
	}, [supported]);

	const cancelSpeech = React.useCallback(() => {
		sessionRef.current += 1;
		clearFallbackTimers();
		if (supported) {
			try {
				window.speechSynthesis.cancel();
			} catch {
				// Ignore cancellation errors on some WebViews
			}
		}
	}, [supported, clearFallbackTimers]);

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

	const speakFrom = React.useCallback(
		(startIndex: number, overrideVoiceUri?: string, overrideRate?: number) => {
			if (!supported) {
				new Notice('Speech synthesis is not supported on this device.');
				return;
			}
			const list = chunksRef.current;
			if (list.length === 0) {
				new Notice('No readable text found in this article.');
				setIsPlaying(false);
				onHighlightChange?.(null);
				return;
			}

			const clampedIndex = Math.max(0, Math.min(startIndex, list.length - 1));
			cancelSpeech();
			const mySession = sessionRef.current;

			setChunkIndex(clampedIndex);
			chunkIndexRef.current = clampedIndex;
			setIsPlaying(true);
			isPlayingRef.current = true;

			const speakNext = (idx: number) => {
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
				const targetUri = overrideVoiceUri ?? voiceUriRef.current;
				const matchedVoice = voicesRef.current.find((v) => v.voiceURI === targetUri);
				if (matchedVoice) {
					utterance.voice = matchedVoice;
					utterance.lang = matchedVoice.lang;
				}
				utterance.rate = activeRate;

				let sawNativeBoundary = false;

				// Start a gentle word-timing fallback ONLY if this voice omits native onboundary events
				utterance.onstart = () => {
					if (sessionRef.current !== mySession) return;
					if (wordSpans.length <= 1) return;

					const probeTimer = window.setTimeout(() => {
						if (sessionRef.current !== mySession || sawNativeBoundary) return;

						// Estimate ~165 WPM scaled by playback rate, weighted by word length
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
					speakNext(idx + 1);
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

			speakNext(clampedIndex);
		},
		[supported, cancelSpeech, clearFallbackTimers, emitChunkHighlight, onHighlightChange]
	);

	// Stop and reset when article changes; auto-start on initial mount if requested
	const mountedArticleRef = React.useRef<string | null>(null);
	React.useEffect(() => {
		const isInitialMount = mountedArticleRef.current === null;
		mountedArticleRef.current = articleId;

		cancelSpeech();
		setChunkIndex(0);
		chunkIndexRef.current = 0;
		setIsPlaying(false);
		isPlayingRef.current = false;
		onHighlightChange?.(null);

		if (isInitialMount && autoStart && supported && chunks.length > 0) {
			const timer = window.setTimeout(() => {
				speakFrom(0);
			}, 60);
			return () => window.clearTimeout(timer);
		}
		return undefined;
	}, [articleId, autoStart, supported, chunks.length, cancelSpeech, speakFrom, onHighlightChange]);

	// Handle click-any-line jump requests from the reader body
	const lastJumpSeqRef = React.useRef<number>(0);
	React.useEffect(() => {
		if (!jumpRequest || jumpRequest.seq === lastJumpSeqRef.current) return;
		lastJumpSeqRef.current = jumpRequest.seq;
		speakFrom(jumpRequest.chunkIndex);
	}, [jumpRequest, speakFrom]);

	// Always stop speech & clear highlights when closing player or unmounting reader
	React.useEffect(() => {
		return () => {
			cancelSpeech();
			onPlayingChange?.(false);
			onHighlightChange?.(null);
		};
	}, [cancelSpeech, onPlayingChange, onHighlightChange]);

	const handleTogglePlayPause = () => {
		if (isPlaying) {
			cancelSpeech();
			setIsPlaying(false);
		} else {
			speakFrom(chunkIndexRef.current);
		}
	};

	const handleSkipPrev = () => {
		const nextIdx = Math.max(0, chunkIndexRef.current - 1);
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
		if (isPlayingRef.current) {
			speakFrom(nextIdx);
		} else {
			setChunkIndex(nextIdx);
			const target = chunks[nextIdx];
			if (target) emitChunkHighlight(target, -1, -1);
		}
	};

	const handleVoiceChange = (nextUri: string) => {
		setSelectedVoiceUri(nextUri);
		voiceUriRef.current = nextUri;
		try {
			window.localStorage.setItem(STORAGE_KEY_VOICE, nextUri);
		} catch {
			// Ignore storage errors
		}
		if (isPlayingRef.current) {
			speakFrom(chunkIndexRef.current, nextUri, rateRef.current);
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
		if (isPlayingRef.current) {
			speakFrom(chunkIndexRef.current, voiceUriRef.current, nextRate);
		}
	};

	const handleClose = () => {
		cancelSpeech();
		setIsPlaying(false);
		onHighlightChange?.(null);
		onClose();
	};

	if (!supported) {
		return (
			<div className="feed-tts-bar">
				<div className="feed-tts-row">
					<span className="feed-tts-unsupported">
						System text-to-speech is not available on this device.
					</span>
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
						title={isPlaying ? 'Pause reading' : 'Play article audio'}
						aria-label={isPlaying ? 'Pause reading' : 'Play article audio'}
					>
						{isPlaying ? '❚❚' : '▶'}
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
						value={selectedVoiceUri}
						onChange={(e) => handleVoiceChange(e.target.value)}
						title="Choose system voice"
						aria-label="Choose system voice"
					>
						{voices.length === 0 ? (
							<option value="">Default system voice</option>
						) : (
							voices.map((voice) => (
								<option key={voice.voiceURI} value={voice.voiceURI}>
									{formatVoiceLabel(voice)}
								</option>
							))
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
						{isPlaying ? currentPreview : 'Click any line in the article to start reading there'}
					</span>
				</div>
			)}
		</div>
	);
};
