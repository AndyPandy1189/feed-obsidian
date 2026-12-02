import test from 'node:test';
import assert from 'node:assert/strict';
import {
	alignBatchToPcmAudio,
	analyzePcmSpeechEnvelope,
	estimateWordTimingWeights,
	resolveHighlightAtTime,
} from '../src/services/audioAligner.ts';
import {
	decodeBase64ToBytes,
	GEMINI_TTS_VOICES,
	parseSampleRateFromMime,
	wrapPcmAsWav,
} from '../src/services/geminiVoices.ts';
import {
	buildGeminiBatch,
	buildSpeechChunks,
	buildSpeechChunksFromBlocks,
	findChunkIndexForBlock,
	formatVoiceLabel,
	rankVoices,
	resolveHighlightInBatch,
	resolveWordBounds,
	splitBlockTextIntoChunks,
	VoiceOption,
} from '../src/services/tts.ts';
import { MemoryArticleCache } from '../src/store/ArticleCache.ts';

test('buildSpeechChunks splits HTML paragraphs and long sentences into clean <=220 char chunks', () => {
	const longSentence =
		'This is a deliberately very long sentence with multiple clauses, commas, and explanations, designed to ensure our speech synthesis chunker splits utterances cleanly at clause or word boundaries so Chromium and Electron never silently cut off audio playback mid-sentence.';

	const html = `
		<h1>Article Title</h1>
		<p>First sentence here. Second sentence follows!</p>
		<pre>const ignoreMe = true;</pre>
		<p>${longSentence}</p>
	`;

	const chunks = buildSpeechChunks('Article Title', html);
	// Title shouldn't be duplicated if h1 matches title
	assert.equal(chunks[0], 'Article Title');
	assert.equal(chunks[1], 'First sentence here.');
	assert.equal(chunks[2], 'Second sentence follows!');
	// Code block skipped
	assert.ok(chunks.every((c) => !c.includes('ignoreMe')));
	// Every chunk stays within the safe utterance budget
	assert.ok(chunks.length >= 5);
	assert.ok(chunks.every((c) => c.length <= 220));
});

test('buildSpeechChunks falls back to summary when contentHtml is empty', () => {
	const chunks = buildSpeechChunks('Headline', '', 'Short summary sentence.');
	assert.deepEqual(chunks, ['Headline', 'Short summary sentence.']);
});

test('rankVoices prioritizes natural/neural voices in the user locale', () => {
	const voices: VoiceOption[] = [
		{ voiceURI: 'fr-1', name: 'Google français', lang: 'fr-FR', localService: false, default: false },
		{ voiceURI: 'en-basic', name: 'Microsoft David Desktop', lang: 'en-US', localService: true, default: true },
		{ voiceURI: 'en-nat', name: 'Microsoft Aria Online (Natural)', lang: 'en-US', localService: false, default: false },
		{ voiceURI: 'en-gb-enh', name: 'Daniel (Enhanced)', lang: 'en-GB', localService: true, default: false },
	];

	const ranked = rankVoices(voices, 'en-US');
	assert.equal(ranked[0].voiceURI, 'en-nat');
	assert.equal(ranked[1].voiceURI, 'en-gb-enh');
	assert.equal(ranked[2].voiceURI, 'en-basic');
	assert.equal(ranked[3].voiceURI, 'fr-1');
	assert.equal(formatVoiceLabel(ranked[0]), 'Microsoft Aria Online (Natural) (en-US)');
});

test('splitBlockTextIntoChunks preserves exact offsets inside block text and maps clicks to sentences', () => {
	const blockText = 'First sentence here. Second sentence follows! And a third one.';
	const spans = splitBlockTextIntoChunks(blockText);
	assert.equal(spans.length, 3);
	for (const span of spans) {
		assert.equal(blockText.slice(span.start, span.end), span.text);
	}

	const chunks = buildSpeechChunksFromBlocks([
		{ blockIndex: 0, text: 'Headline' },
		{ blockIndex: 1, text: blockText },
	]);
	// Clicking inside "Second" (offset 23) jumps directly to chunk 2 ("Second sentence follows!")
	const clickedChunk = findChunkIndexForBlock(chunks, 1, 23);
	assert.equal(chunks[clickedChunk]?.text, 'Second sentence follows!');

	// Clicking without offset jumps to first sentence of the block
	assert.equal(chunks[findChunkIndexForBlock(chunks, 1)]?.text, 'First sentence here.');
});

test('resolveWordBounds resolves exact word boundaries with or without charLength', () => {
	const sentence = 'Hello beautiful world!';
	assert.deepEqual(resolveWordBounds(sentence, 6, 9), { start: 6, end: 15 });
	assert.deepEqual(resolveWordBounds(sentence, 6), { start: 6, end: 15 });
	assert.deepEqual(resolveWordBounds(sentence, 16), { start: 16, end: 22 });
	assert.equal(sentence.slice(6, 15), 'beautiful');
});

test('wrapPcmAsWav produces a valid 44-byte RIFF/WAVE header around 24kHz 16-bit mono PCM', () => {
	const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
	const wav = wrapPcmAsWav(pcm, 24000, 1, 16);
	assert.equal(wav.byteLength, 44 + pcm.byteLength);

	const view = new DataView(wav.buffer);
	const ascii = (offset: number, len: number) =>
		String.fromCharCode(...Array.from(wav.slice(offset, offset + len)));

	assert.equal(ascii(0, 4), 'RIFF');
	assert.equal(view.getUint32(4, true), 36 + pcm.byteLength);
	assert.equal(ascii(8, 4), 'WAVE');
	assert.equal(ascii(12, 4), 'fmt ');
	assert.equal(view.getUint16(20, true), 1); // PCM
	assert.equal(view.getUint16(22, true), 1); // mono
	assert.equal(view.getUint32(24, true), 24000); // sampleRate
	assert.equal(view.getUint32(28, true), 48000); // byteRate
	assert.equal(view.getUint16(32, true), 2); // blockAlign
	assert.equal(view.getUint16(34, true), 16); // bitsPerSample
	assert.equal(ascii(36, 4), 'data');
	assert.equal(view.getUint32(40, true), pcm.byteLength);
	assert.deepEqual(Array.from(wav.slice(44)), Array.from(pcm));

	assert.equal(parseSampleRateFromMime('audio/L16;codec=pcm;rate=24000'), 24000);
	assert.equal(parseSampleRateFromMime('audio/L16;rate=16000'), 16000);
	assert.equal(parseSampleRateFromMime(undefined), 24000);
	assert.deepEqual(Array.from(decodeBase64ToBytes('AQIDBA==')), [1, 2, 3, 4]);
	assert.equal(GEMINI_TTS_VOICES.length, 30);
});

test('buildGeminiBatch groups multiple paragraphs up to maxChars and maps progress across blocks', () => {
	const chunks = buildSpeechChunksFromBlocks([
		{ blockIndex: 0, text: 'Article Headline' },
		{ blockIndex: 1, text: 'First paragraph has two sentences. Here is the second one.' },
		{ blockIndex: 2, text: 'Second paragraph continues the story with more detail.' },
		{ blockIndex: 3, text: 'Third paragraph wraps everything up cleanly.' },
	]);

	// All 5 chunks fit easily in one 1400-char Gemini batch
	const fullBatch = buildGeminiBatch(chunks, 0, 1400);
	assert.ok(fullBatch);
	assert.equal(fullBatch.startChunkIndex, 0);
	assert.equal(fullBatch.endChunkIndex, chunks.length - 1);
	assert.ok(fullBatch.text.includes('\n\n'));

	// Progress near 0 highlights block 0 (Headline); progress near 0.95 highlights block 3
	const startState = resolveHighlightInBatch(fullBatch, 0.01);
	const endState = resolveHighlightInBatch(fullBatch, 0.95);
	assert.equal(startState?.highlight.blockIndex, 0);
	assert.equal(endState?.highlight.blockIndex, 3);
	assert.ok((endState?.highlight.wordEndInBlock ?? 0) > (endState?.highlight.wordStartInBlock ?? 0));

	// Tighter char cap splits cleanly into sequential batches
	const smallBatch = buildGeminiBatch(chunks, 0, 80);
	assert.ok(smallBatch);
	assert.ok(smallBatch.endChunkIndex < chunks.length - 1);
	const nextBatch = buildGeminiBatch(chunks, smallBatch.endChunkIndex + 1, 80);
	assert.ok(nextBatch);
	assert.equal(nextBatch.startChunkIndex, smallBatch.endChunkIndex + 1);
});

test('alignBatchToPcmAudio trims leading/trailing silence and anchors paragraph pauses to real PCM timing', () => {
	const sampleRate = 24000;
	const totalSec = 6.2;
	const totalSamples = Math.round(totalSec * sampleRate);
	const pcm = new Uint8Array(totalSamples * 2);
	const view = new DataView(pcm.buffer);

	// Fill voiced intervals with a clean 440Hz tone; leave silence everywhere else:
	// 0.0-0.6s: leading silence
	// 0.6-3.0s: Paragraph 0 (spoken slowly)
	// 3.0-3.6s: 600ms paragraph pause
	// 3.6-5.4s: Paragraph 1 (spoken faster)
	// 5.4-6.2s: trailing silence
	const fillTone = (startSec: number, endSec: number) => {
		const s0 = Math.round(startSec * sampleRate);
		const s1 = Math.round(endSec * sampleRate);
		for (let i = s0; i < s1; i++) {
			const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 14000);
			view.setInt16(i * 2, sample, true);
		}
	};
	fillTone(0.6, 3.0);
	fillTone(3.6, 5.4);

	const env = analyzePcmSpeechEnvelope(pcm, sampleRate);
	assert.ok(env.speechStartSec >= 0.54 && env.speechStartSec <= 0.64);
	assert.ok(env.speechEndSec >= 5.36 && env.speechEndSec <= 5.48);
	assert.equal(env.gaps.length, 1);
	assert.ok(Math.abs(env.gaps[0].startSec - 3.0) <= 0.04);
	assert.ok(Math.abs(env.gaps[0].endSec - 3.6) <= 0.04);

	const chunks = buildSpeechChunksFromBlocks([
		{ blockIndex: 0, text: 'First paragraph spoken slowly.' },
		{ blockIndex: 1, text: 'Second paragraph spoken much faster now.' },
	]);
	const batch = buildGeminiBatch(chunks, 0, 950);
	assert.ok(batch);

	const timed = alignBatchToPcmAudio(batch, pcm, sampleRate);
	assert.equal(timed.segments.length, 2);
	assert.ok(Math.abs(timed.segments[0].endSec - 3.0) <= 0.06);
	assert.ok(Math.abs(timed.segments[1].startSec - 3.6) <= 0.06);

	// At 2.8s we are still on block 0; at 3.65s we have cleanly entered block 1's first word
	const at28 = resolveHighlightAtTime(timed, 2.8);
	const at365 = resolveHighlightAtTime(timed, 3.65);
	assert.equal(at28?.highlight.blockIndex, 0);
	assert.equal(at365?.highlight.blockIndex, 1);
	assert.equal(at365?.highlight.wordStartInBlock, 0);
	assert.equal(at365?.highlight.wordEndInBlock, 6); // "Second"

	// Acronym and numbers get higher spoken weight than short articles
	assert.ok(estimateWordTimingWeights('2026').speakWeight > estimateWordTimingWeights('a').speakWeight);
	assert.ok(estimateWordTimingWeights('RSS').speakWeight > estimateWordTimingWeights('in').speakWeight);
});

test('MemoryArticleCache stores TTS audio sections, refreshes LRU on read, and prunes by byte/entry limits', async () => {
	// Cap at 100 bytes and 3 entries
	const cache = new MemoryArticleCache(100, 3);
	const mkBytes = (len: number, fill: number) => new Uint8Array(len).fill(fill).buffer;

	await cache.putTtsAudio({
		cacheKey: 'k1',
		articleId: 'a1',
		bytes: mkBytes(40, 1),
		mimeType: 'audio/wav',
	});
	await cache.putTtsAudio({
		cacheKey: 'k2',
		articleId: 'a1',
		bytes: mkBytes(40, 2),
		mimeType: 'audio/wav',
	});

	let stats = await cache.getTtsAudioStats();
	assert.deepEqual(stats, { count: 2, bytes: 80 });

	// Reading k1 refreshes its recency so k2 becomes the oldest
	const hit1 = await cache.getTtsAudio('k1');
	assert.ok(hit1);
	assert.equal(hit1.bytes.byteLength, 40);
	assert.equal(new Uint8Array(hit1.bytes)[0], 1);

	// Adding k3 (40 bytes -> 120 > 100 byte cap) should evict k2, keeping k1 and k3
	await cache.putTtsAudio({
		cacheKey: 'k3',
		articleId: 'a2',
		bytes: mkBytes(40, 3),
		mimeType: 'audio/wav',
	});

	assert.equal(await cache.getTtsAudio('k2'), null);
	assert.ok(await cache.getTtsAudio('k1'));
	assert.ok(await cache.getTtsAudio('k3'));
	stats = await cache.getTtsAudioStats();
	assert.deepEqual(stats, { count: 2, bytes: 80 });

	// Adding two tiny entries (10 bytes each) pushes count to 4 > maxAudioEntries (3) -> evicts oldest
	await cache.putTtsAudio({
		cacheKey: 'k4',
		articleId: 'a3',
		bytes: mkBytes(10, 4),
		mimeType: 'audio/wav',
	});
	await cache.putTtsAudio({
		cacheKey: 'k5',
		articleId: 'a3',
		bytes: mkBytes(10, 5),
		mimeType: 'audio/wav',
	});
	stats = await cache.getTtsAudioStats();
	assert.equal(stats.count, 3);
	assert.equal(await cache.getTtsAudio('k1'), null);

	// Clearing wipes everything and returns previous count
	const cleared = await cache.clearTtsAudio();
	assert.equal(cleared, 3);
	assert.deepEqual(await cache.getTtsAudioStats(), { count: 0, bytes: 0 });
});
