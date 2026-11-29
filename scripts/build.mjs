import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build, context } from 'esbuild';

const base = new URL('../', import.meta.url);
const read = file => readFile(new URL(file, base), 'utf8');
const [{ version }, project, upstream] = await Promise.all([
  read('package.json').then(JSON.parse), read('LICENSE'), read('licenses/infoxica-MIT.txt'),
]);

const header = `// ==UserScript==
// @name         ChatGPT Mobile Reader
// @namespace    chatgpt-mobile-reader
// @version      ${version}
// @description  ChatGPT 原生朗读、连续播放、对话目录和阅读暂存
// @match        https://chatgpt.com/*
// @run-at       document-start
// @sandbox      raw
// @grant        none
// @noframes
// @license      MIT
// ==/UserScript==

/*
ChatGPT Mobile Reader
${project.trim()}

Audio retention and MSE fallback adapted from Infoxica / ChatGPT Audio Controls
1.4.2 candidate at a4e909f9f6516845881350046fdcf13b3d6ab2b7.
https://github.com/infoxica/chatgpt-audio-controls

${upstream.trim()}
*/`;

const options = {
  absWorkingDir: fileURLToPath(base),
  entryPoints: ['src/main.ts'],
  outfile: 'dist/chatgpt-mobile-reader.user.js',
  bundle: true,
  format: 'iife',
  target: ['firefox128', 'chrome120'],
  loader: { '.css': 'text' },
  banner: { js: header },
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'info',
};

if (process.argv.includes('--watch')) await (await context(options)).watch();
else await build(options);
