import { GeminiBatch, SpeechChunk, TtsHighlightState, WordSpan } from './tts';

export interface DetectedSilenceGap {
	startSec: number;
	endSec: number;
	midSec: number;
	durationSec: number;
}

export interface TimedWord {
	start: number;
	end: number;
	startSec: number;
	endSec: number;
}

export interface TimedBatchSegment {
	chunk: SpeechChunk;
	startSec: number;
	endSec: number;
	words: TimedWord[];
}

export interface TimedGeminiBatch {
	batch: GeminiBatch;
	durationSec: number;
	speechStartSec: number;
	speechEndSec: number;
	segments: TimedBatchSegment[];
}

export interface SpeechEnvelopeAnalysis {
	durationSec: number;
	speechStartSec: number;
	speechEndSec: number;
	gaps: DetectedSilenceGap[];
}

const FRAME_DURATION_SEC = 0.02; // 20 ms analysis frames
const MIN_SILENCE_GAP_SEC = 0.14; // 140 ms minimum pause to count as a sentence/clause gap

/**
 * Estimates spoken duration weight (syllable + pronunciation length) and trailing
 * punctuation pause weight for a single word token.
 */
export function estimateWordTimingWeights(word: string): { speakWeight: number; pauseWeight: number } {
	const trimmed = word.trim();
	if (!trimmed) return { speakWeight: 1, pauseWeight: 0 };

	// Trailing punctuation pause
	let pauseWeight = 0;
	const tailMatch = trimmed.match(/([.!?,;:—–…]+)["'”’)\]]*$/);
	if (tailMatch) {
		const punct = tailMatch[1];
		if (/[.!?…]/.test(punct)) {
			pauseWeight = 3.2;
		} else if (/[,;:—–]/.test(punct)) {
			pauseWeight = 1.8;
		}
	}

	const core = trimmed.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '');
	if (!core) {
		return { speakWeight: 0.6, pauseWeight };
	}

	// Numbers (e.g. "2026", "42") are spoken multi-syllabically
	if (/^\d[\d,.:/-]*$/.test(core)) {
		const digitCount = (core.match(/\d/g) || []).length;
		return { speakWeight: Math.max(1.4, digitCount * 1.35), pauseWeight };
	}

	// Short ALL-CAPS acronyms (e.g. "RSS", "API", "WSJ") are spelled letter-by-letter
	if (core.length >= 2 && core.length <= 5 && /^[A-Z]+$/.test(core)) {
		return { speakWeight: core.length * 1.3, pauseWeight };
	}

	// Syllable estimate via vowel clusters (English heuristic)
	const lower = core.toLowerCase();
	const vowelGroups = lower.match(/[aeiouy]+/g);
	let syllables = vowelGroups ? vowelGroups.length : 1;
	if (lower.length > 3 && lower.endsWith('e') && !lower.endsWith('le')) {
		syllables = Math.max(1, syllables - 1);
	}

	const speakWeight = 0.65 + syllables * 1.15 + Math.min(core.length, 14) * 0.08;
	return { speakWeight, pauseWeight };
}

/**
 * Analyzes raw 16-bit signed little-endian mono PCM audio to find exact speech onset,
 * speech end, and real silent pauses between paragraphs/sentences.
 * Runs in ~2-3ms even for 60s of 24kHz audio by striding 4 samples per envelope point.
 */
export function analyzePcmSpeechEnvelope(
	pcmBytes: Uint8Array,
	sampleRate = 24000
): SpeechEnvelopeAnalysis {
	const totalSamples = Math.floor(pcmBytes.byteLength / 2);
	const durationSec = totalSamples / Math.max(1, sampleRate);
	if (totalSamples === 0) {
		return { durationSec: 0, speechStartSec: 0, speechEndSec: 0, gaps: [] };
	}

	const samplesPerFrame = Math.max(1, Math.round(sampleRate * FRAME_DURATION_SEC));
	const frameCount = Math.floor(totalSamples / samplesPerFrame);
	if (frameCount === 0) {
		return { durationSec, speechStartSec: 0, speechEndSec: durationSec, gaps: [] };
	}

	const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength);
	const rms = new Float32Array(frameCount);
	const stride = 4;

	for (let f = 0; f < frameCount; f++) {
		const startSample = f * samplesPerFrame;
		const endSample = Math.min(totalSamples, startSample + samplesPerFrame);
		let sumSq = 0;
		let count = 0;
		for (let s = startSample; s < endSample; s += stride) {
			const val = view.getInt16(s * 2, true) / 32768;
			sumSq += val * val;
			count++;
		}
		rms[f] = count > 0 ? Math.sqrt(sumSq / count) : 0;
	}

	// Adaptive threshold based on 85th-percentile voice energy (works for both soft & loud voices)
	const sorted = Array.from(rms).sort((a, b) => a - b);
	const p85 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.85))] || 0;
	if (p85 < 0.002) {
		return { durationSec, speechStartSec: 0, speechEndSec: durationSec, gaps: [] };
	}
	const silenceThreshold = Math.max(0.004, p85 * 0.14);

	let firstVoiced = 0;
	while (firstVoiced < frameCount && rms[firstVoiced] <= silenceThreshold) {
		firstVoiced++;
	}
	let lastVoiced = frameCount - 1;
	while (lastVoiced > firstVoiced && rms[lastVoiced] <= silenceThreshold) {
		lastVoiced--;
	}

	const speechStartFrame = Math.max(0, firstVoiced - 1);
	const speechEndFrame = Math.min(frameCount, lastVoiced + 2);
	const speechStartSec = speechStartFrame * FRAME_DURATION_SEC;
	const speechEndSec = Math.min(durationSec, speechEndFrame * FRAME_DURATION_SEC);

	// Detect contiguous low-energy silence gaps inside [speechStartFrame, speechEndFrame]
	const minGapFrames = Math.max(2, Math.round(MIN_SILENCE_GAP_SEC / FRAME_DURATION_SEC));
	const gaps: DetectedSilenceGap[] = [];
	let gapStart = -1;

	for (let f = speechStartFrame; f < speechEndFrame; f++) {
		if (rms[f] <= silenceThreshold) {
			if (gapStart === -1) gapStart = f;
		} else if (gapStart !== -1) {
			const len = f - gapStart;
			if (len >= minGapFrames) {
				const startSec = gapStart * FRAME_DURATION_SEC;
				const endSec = f * FRAME_DURATION_SEC;
				gaps.push({
					startSec,
					endSec,
					midSec: (startSec + endSec) / 2,
					durationSec: endSec - startSec,
				});
			}
			gapStart = -1;
		}
	}

	return { durationSec, speechStartSec, speechEndSec, gaps };
}

interface SegmentWeightInfo {
	wordWeights: Array<{ speakWeight: number; pauseWeight: number }>;
	totalWordWeight: number;
}

function buildTimedWordsForSegment(
	wordSpans: WordSpan[],
	wordWeights: Array<{ speakWeight: number; pauseWeight: number }>,
	segStartSec: number,
	segEndSec: number
): TimedWord[] {
	if (wordSpans.length === 0) return [];
	const segDuration = Math.max(0.02, segEndSec - segStartSec);

	// Exclude the final word's trailing pause from word-span stretching so the last word finishes cleanly
	let totalUnits = 0;
	for (let i = 0; i < wordWeights.length; i++) {
		totalUnits += wordWeights[i].speakWeight;
		if (i < wordWeights.length - 1) {
			totalUnits += wordWeights[i].pauseWeight;
		}
	}
	if (totalUnits <= 0) totalUnits = 1;

	const timedWords: TimedWord[] = [];
	let cursorUnits = 0;
	for (let i = 0; i < wordSpans.length; i++) {
		const w = wordWeights[i];
		const startSec = segStartSec + (cursorUnits / totalUnits) * segDuration;
		const speakEndUnits = cursorUnits + w.speakWeight;
		const endSec = segStartSec + (speakEndUnits / totalUnits) * segDuration;

		timedWords.push({
			start: wordSpans[i].start,
			end: wordSpans[i].end,
			startSec,
			endSec,
		});

		cursorUnits = speakEndUnits + (i < wordWeights.length - 1 ? w.pauseWeight : 0);
	}

	return timedWords;
}

/**
 * Aligns a multi-paragraph GeminiBatch against real PCM speech pauses so paragraph
 * and sentence transitions re-lock to the speaker's actual voice timing instead of drifting.
 */
export function alignBatchToPcmAudio(
	batch: GeminiBatch,
	pcmBytes: Uint8Array,
	sampleRate = 24000
): TimedGeminiBatch {
	const envelope = analyzePcmSpeechEnvelope(pcmBytes, sampleRate);
	return alignBatchToEnvelope(batch, envelope);
}

/**
 * Fallback alignment when raw PCM is unavailable (e.g. pre-encoded MP3/OGG container).
 */
export function alignBatchToDuration(batch: GeminiBatch, durationSec: number): TimedGeminiBatch {
	return alignBatchToEnvelope(batch, {
		durationSec,
		speechStartSec: 0,
		speechEndSec: durationSec,
		gaps: [],
	});
}

export function alignBatchToEnvelope(
	batch: GeminiBatch,
	envelope: SpeechEnvelopeAnalysis
): TimedGeminiBatch {
	const { durationSec, speechStartSec, speechEndSec, gaps } = envelope;
	const segCount = batch.segments.length;
	if (segCount === 0 || durationSec <= 0) {
		return {
			batch,
			durationSec,
			speechStartSec,
			speechEndSec,
			segments: [],
		};
	}

	const segInfos: SegmentWeightInfo[] = batch.segments.map((seg) => {
		const wordWeights = seg.wordSpans.map((w) => estimateWordTimingWeights(w.text));
		let totalWordWeight = 0;
		for (let i = 0; i < wordWeights.length; i++) {
			totalWordWeight += wordWeights[i].speakWeight;
			if (i < wordWeights.length - 1) {
				totalWordWeight += wordWeights[i].pauseWeight;
			}
		}
		return { wordWeights, totalWordWeight: Math.max(1, totalWordWeight) };
	});

	// Expected relative pause weight between adjacent segments (higher for paragraph breaks)
	const boundaryPauseWeights: number[] = [];
	for (let b = 0; b < segCount - 1; b++) {
		const isPara = batch.segments[b].chunk.blockIndex !== batch.segments[b + 1].chunk.blockIndex;
		boundaryPauseWeights.push(isPara ? 9 : 4);
	}

	// Track exact start/end seconds for every segment boundary:
	// boundaryAnchor[b] = { endPrevSec, startNextSec } between segment b and b+1
	const boundaryAnchors: Array<{ endPrevSec: number; startNextSec: number } | null> = new Array(
		Math.max(0, segCount - 1)
	).fill(null);

	const usedGapIndices = new Set<number>();

	const computeExpectedTimes = (
		fromSeg: number,
		toSeg: number,
		windowStartSec: number,
		windowEndSec: number
	): number[] => {
		let totalW = 0;
		for (let i = fromSeg; i <= toSeg; i++) {
			totalW += segInfos[i].totalWordWeight;
			if (i < toSeg) totalW += boundaryPauseWeights[i];
		}
		if (totalW <= 0) totalW = 1;
		const span = Math.max(0.01, windowEndSec - windowStartSec);
		const result: number[] = [];
		let acc = 0;
		for (let i = fromSeg; i < toSeg; i++) {
			acc += segInfos[i].totalWordWeight;
			const midPauseW = acc + boundaryPauseWeights[i] * 0.5;
			result.push(windowStartSec + (midPauseW / totalW) * span);
			acc += boundaryPauseWeights[i];
		}
		return result;
	};

	const matchBoundariesInRange = (
		boundaryIndices: number[],
		expectedTimes: Map<number, number>,
		windowStartSec: number,
		windowEndSec: number,
		minGapDurationSec: number,
		toleranceRatio: number
	) => {
		const windowDur = Math.max(0.1, windowEndSec - windowStartSec);
		const maxDist = Math.max(0.9, windowDur * toleranceRatio);
		let minAllowedSec = windowStartSec + 0.08;

		for (let idx = 0; idx < boundaryIndices.length; idx++) {
			const b = boundaryIndices[idx];
			const expSec = expectedTimes.get(b);
			if (expSec === undefined) continue;

			const maxAllowedSec = windowEndSec - 0.08;
			let bestGapIdx = -1;
			let bestScore = -Infinity;

			for (let g = 0; g < gaps.length; g++) {
				if (usedGapIndices.has(g)) continue;
				const gap = gaps[g];
				if (gap.durationSec < minGapDurationSec) continue;
				if (gap.midSec <= minAllowedSec || gap.midSec >= maxAllowedSec) continue;

				const dist = Math.abs(gap.midSec - expSec);
				if (dist > maxDist) continue;

				// Prefer closer pauses and longer pauses (especially at paragraph breaks)
				const score = gap.durationSec * 2.2 - (dist / maxDist) * 1.4;
				if (score > bestScore) {
					bestScore = score;
					bestGapIdx = g;
				}
			}

			if (bestGapIdx !== -1) {
				usedGapIndices.add(bestGapIdx);
				const gap = gaps[bestGapIdx];
				boundaryAnchors[b] = {
					endPrevSec: gap.startSec,
					startNextSec: gap.endSec,
				};
				minAllowedSec = gap.endSec + 0.08;
			}
		}
	};

	if (segCount > 1 && gaps.length > 0 && speechEndSec > speechStartSec) {
		// Pass 1: Anchor major paragraph breaks first across the whole batch
		const allExpected = computeExpectedTimes(0, segCount - 1, speechStartSec, speechEndSec);
		const paraBoundaries: number[] = [];
		const paraExpectedMap = new Map<number, number>();
		for (let b = 0; b < segCount - 1; b++) {
			if (batch.segments[b].chunk.blockIndex !== batch.segments[b + 1].chunk.blockIndex) {
				paraBoundaries.push(b);
				paraExpectedMap.set(b, allExpected[b]);
			}
		}
		if (paraBoundaries.length > 0) {
			matchBoundariesInRange(paraBoundaries, paraExpectedMap, speechStartSec, speechEndSec, 0.22, 0.24);
		}

		// Pass 2: Anchor intra-paragraph sentence breaks within each anchored span
		let spanStartSeg = 0;
		let spanStartSec = speechStartSec;
		for (let b = 0; b <= segCount - 1; b++) {
			const isEnd = b === segCount - 1;
			const anchor = !isEnd ? boundaryAnchors[b] : null;
			if (isEnd || anchor) {
				const spanEndSeg = b;
				const spanEndSec = anchor ? anchor.endPrevSec : speechEndSec;
				if (spanEndSeg > spanStartSeg) {
					const localExpected = computeExpectedTimes(spanStartSeg, spanEndSeg, spanStartSec, spanEndSec);
					const sentBoundaries: number[] = [];
					const sentMap = new Map<number, number>();
					for (let sb = spanStartSeg; sb < spanEndSeg; sb++) {
						if (!boundaryAnchors[sb]) {
							sentBoundaries.push(sb);
							sentMap.set(sb, localExpected[sb - spanStartSeg]);
						}
					}
					if (sentBoundaries.length > 0) {
						matchBoundariesInRange(sentBoundaries, sentMap, spanStartSec, spanEndSec, MIN_SILENCE_GAP_SEC, 0.26);
					}
				}
				if (anchor) {
					spanStartSeg = b + 1;
					spanStartSec = anchor.startNextSec;
				}
			}
		}
	}

	// Compute final [startSec, endSec] for every segment by interpolating between anchored boundaries
	const segStarts = new Array<number>(segCount).fill(speechStartSec);
	const segEnds = new Array<number>(segCount).fill(speechEndSec);

	let curStartSeg = 0;
	let curStartSec = speechStartSec;
	for (let b = 0; b <= segCount - 1; b++) {
		const isEnd = b === segCount - 1;
		const anchor = !isEnd ? boundaryAnchors[b] : null;
		if (isEnd || anchor) {
			const curEndSeg = b;
			const curEndSec = anchor ? anchor.endPrevSec : speechEndSec;

			let totalW = 0;
			for (let i = curStartSeg; i <= curEndSeg; i++) {
				totalW += segInfos[i].totalWordWeight;
				if (i < curEndSeg) totalW += boundaryPauseWeights[i];
			}
			if (totalW <= 0) totalW = 1;
			const spanDur = Math.max(0.02, curEndSec - curStartSec);

			let acc = 0;
			for (let i = curStartSeg; i <= curEndSeg; i++) {
				segStarts[i] = curStartSec + (acc / totalW) * spanDur;
				acc += segInfos[i].totalWordWeight;
				segEnds[i] = curStartSec + (acc / totalW) * spanDur;
				if (i < curEndSeg) {
					acc += boundaryPauseWeights[i];
				}
			}

			if (anchor) {
				curStartSeg = b + 1;
				curStartSec = anchor.startNextSec;
			}
		}
	}

	const timedSegments: TimedBatchSegment[] = batch.segments.map((seg, i) => ({
		chunk: seg.chunk,
		startSec: segStarts[i],
		endSec: segEnds[i],
		words: buildTimedWordsForSegment(seg.wordSpans, segInfos[i].wordWeights, segStarts[i], segEnds[i]),
	}));

	return {
		batch,
		durationSec,
		speechStartSec,
		speechEndSec,
		segments: timedSegments,
	};
}

/**
 * Resolves the exact active chunk, block, and word highlight at any playback timestamp (in media seconds).
 * Works identically at 0.75x, 1x, 1.25x, 1.5x, 1.75x, and 2x because HTML5 audio.currentTime
 * is always in unscaled media seconds.
 */
export function resolveHighlightAtTime(
	timed: TimedGeminiBatch,
	currentTimeSec: number
): { chunkIndex: number; highlight: TtsHighlightState } | null {
	const segs = timed.segments;
	if (segs.length === 0) return null;

	// Before first spoken word: highlight the first block/word cleanly
	if (currentTimeSec <= segs[0].startSec) {
		const first = segs[0];
		const w = first.words[0];
		return {
			chunkIndex: first.chunk.chunkIndex,
			highlight: {
				blockIndex: first.chunk.blockIndex,
				chunkStartInBlock: first.chunk.startInBlock,
				chunkEndInBlock: first.chunk.endInBlock,
				wordStartInBlock: w ? first.chunk.startInBlock + w.start : -1,
				wordEndInBlock: w ? first.chunk.startInBlock + w.end : -1,
			},
		};
	}

	// Find active segment (if sitting in a pause gap between segments, stay on the segment just finished
	// until the next segment actually starts speaking)
	let activeSeg = segs[segs.length - 1];
	for (let i = 0; i < segs.length; i++) {
		const seg = segs[i];
		const nextSeg = segs[i + 1];
		if (currentTimeSec <= seg.endSec || !nextSeg || currentTimeSec < nextSeg.startSec) {
			activeSeg = seg;
			break;
		}
	}

	const { chunk, words } = activeSeg;
	let activeWord = words[words.length - 1];
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		const nextW = words[i + 1];
		if (currentTimeSec <= w.endSec || !nextW || currentTimeSec < nextW.startSec) {
			activeWord = w;
			break;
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
