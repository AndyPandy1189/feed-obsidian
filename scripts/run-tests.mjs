import esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const testDir = path.resolve('tests');
const testFiles = fs
	.readdirSync(testDir)
	.filter((f) => f.endsWith('.test.ts'))
	.map((f) => path.join(testDir, f));

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-obsidian-tests-'));

try {
	await esbuild.build({
		entryPoints: testFiles,
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'node20',
		outdir: outDir,
		outExtension: { '.js': '.cjs' },
		external: ['obsidian'],
	});

	const builtFiles = fs
		.readdirSync(outDir)
		.filter((f) => f.endsWith('.cjs'))
		.map((f) => path.join(outDir, f));

	execFileSync(process.execPath, ['--test', ...builtFiles], { stdio: 'inherit' });
} finally {
	fs.rmSync(outDir, { recursive: true, force: true });
}
