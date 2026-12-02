import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSpeechChunks, formatVoiceLabel, rankVoices, VoiceOption } from '../src/services/tts.ts';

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
