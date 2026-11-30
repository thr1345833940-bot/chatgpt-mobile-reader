import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

function wav(seconds) {
  const rate = 8000;
  const size = Math.floor(rate * seconds) * 2;
  const data = Buffer.alloc(44 + size);
  data.write('RIFF'); data.writeUInt32LE(36 + size, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write('data', 36); data.writeUInt32LE(size, 40);
  return data;
}

createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1:4179');
  const messagesPage = url.pathname.match(/^\/backend-api\/conversations\/([\w-]+)\/messages$/);
  if (messagesPage) {
    const id = messagesPage[1];
    const end = Number(url.searchParams.get('before') ?? url.searchParams.get('turns') ?? 10);
    const start = Math.max(0, end - Number(url.searchParams.get('num_turns') ?? 15));
    const messages = [];
    for (let index = start + 1; index <= end; index++) {
      for (const role of ['user', 'assistant']) {
        const key = id + '-' + (role === 'user' ? 'q' : 'a') + index;
        const text = role === 'user' ? id + ' 提问 ' + index + ' 如何保持阅读连续性？' : '回答 ' + key;
        messages.push({ id: key, author: { role }, content: { parts: [text] }, create_time: index * 2 + Number(role === 'assistant') });
      }
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ messages: messages.reverse(), page_info: {
      has_previous_page: start > 0, start_cursor: String(start),
    } }));
    return;
  }
  const history = url.pathname.match(/^\/backend-api\/conversation\/(\w+)$/);
  if (history) {
    const id = history[1];
    const count = Number(url.searchParams.get('turns') ?? 10);
    const mapping = { root: { parent: null, message: null } };
    let prior = 'root';
    for (let index = 1; index <= count; index++) {
      for (const role of ['user', 'assistant']) {
        const key = id + '-' + (role === 'user' ? 'q' : 'a') + index;
        const text = role === 'user' ? id + ' 提问 ' + index + ' 如何保持阅读连续性？' : '回答 ' + key;
        mapping[key] = { parent: prior, message: { id: key, author: { role }, content: { parts: [text] } } };
        prior = key;
      }
    }
    mapping.offBranch = { parent: id + '-q1', message: { id: 'offBranch', author: { role: 'assistant' }, content: { parts: ['不在当前分支'] } } };
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ mapping, current_node: prior }));
    return;
  }
  if (/^\/backend-api\/(?:synthesize|speech\/generation)$/.test(url.pathname)) {
    if (url.searchParams.get('format') === 'webm') {
      const bytes = await readFile(new URL('speech-test.webm', import.meta.url));
      response.writeHead(200, { 'Content-Type': 'audio/webm; codecs="opus"', 'Content-Length': bytes.length });
      response.end(bytes);
      return;
    }
    const bytes = wav(Math.max(0.25, Math.min(700, Number(url.searchParams.get('seconds')) || 2)));
    response.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': bytes.length });
    response.end(bytes);
    return;
  }
  if (url.pathname === '/') {
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mobile Reader fixtures</title>');
    return;
  }
  try {
    const data = await readFile(new URL('chat.html', import.meta.url));
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(data);
  } catch {
    response.writeHead(404);
    response.end();
  }
}).listen(4179, '127.0.0.1');
