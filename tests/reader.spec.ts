import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';

interface Fixture {
  active?: { id: string; audio: HTMLAudioElement };
  scroller: HTMLElement;
  stats: { history: (string | number | null)[]; requests: string[]; plays: string[]; submitted: number; overlap: number };
  blockNext(): void;
  releaseStart(): void;
  finish(): void;
  generate(): void;
  navigate(id: string): void;
  replaceBranch(index: number): void;
  scroll(ratio: number): void;
  select(answer: string, paragraph?: number): void;
}

declare global {
  interface Window {
    fixture: Fixture;
    fixtureBlockPlay?: boolean;
    fixtureCopied?: string;
    fixtureReleaseCopy?: () => void;
    fixtureSpeech?: { step(): void; aborted: boolean; count: number };
  }
}

const script = await readFile(new URL('../dist/chatgpt-mobile-reader.user.js', import.meta.url), 'utf8');
const permissionsFixture = `
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (window.fixtureBlockPlay) {
      window.fixtureBlockPlay = false;
      return Promise.reject(new DOMException('Fixture requires a tap', 'NotAllowedError'));
    }
    return play.call(this);
  };
`;

async function load(page: Page, query: string, id: string, before = ''): Promise<void> {
  await page.addInitScript({ content: '(function(){' + permissionsFixture + before + '\n' + script + '\n})()' });
  await page.goto('/c/' + id + (query ? '?' + query : ''));
}

async function open(page: Page, query = '', id = 'alpha', before = ''): Promise<void> {
  await load(page, query, id, `
    const settingsKey = 'chatgpt-mobile-reader:v1:settings';
    if (!localStorage.getItem(settingsKey)) localStorage.setItem(settingsKey, JSON.stringify({ immersive: false }));
  ` + before);
  await expect(page.locator('.toc-button')).toBeVisible();
}

async function swipeBody(page: Page, y: number, x = 0, twoFingers = false): Promise<void> {
  await page.locator('.thread-scroll-container').evaluate((target, { x, y, twoFingers }) => {
    const touch = (identifier: number, dx = 0, dy = 0) =>
      new Touch({ identifier, target, clientX: 70 + dx, clientY: 195 + dy });
    const send = (type: string, touches: Touch[]) =>
      target.dispatchEvent(new TouchEvent(type, { bubbles: true, touches }));
    const second = twoFingers ? [touch(1, 40)] : [];
    send('touchstart', [touch(0), ...second]);
    send('touchmove', [touch(0, x, y), ...second]);
    send('touchend', []);
  }, { y, x, twoFingers });
}

async function chapter(page: Page, number: number): Promise<void> {
  if (await page.locator('.toc-button').isVisible()) await page.locator('.toc-button').click();
  else {
    if (await page.locator('.quick-menu').isHidden()) {
      if (await page.locator('.bar').isVisible()) await page.locator('.ball').tap();
      await page.locator('.ball').tap();
    }
    await page.locator('.quick-toc').click();
  }
  await page.getByRole('button', { name: '朗读第 ' + number + ' 条', exact: true }).click();
  await expect(page.locator('.sheet')).not.toBeVisible();
}

async function expand(page: Page): Promise<void> {
  if (await page.locator('.bar').isHidden()) {
    if (await page.locator('.quick-menu').isHidden()) await page.locator('.ball').tap();
    await page.locator('.quick-more').click();
  }
  if (await page.locator('.expanded').isHidden()) await page.locator('.compact .title').click();
  await expect(page.locator('.expanded')).toBeVisible();
}

function seek(page: Page, seconds: number) { return page.getByRole('slider', { name: '播放进度' }).fill(String(seconds)); }

async function active(page: Page, id: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => window.fixture.active?.id)).toBe(id);
  await expect(page.locator('.main-play')).toHaveAttribute('aria-label', '暂停');
  await expect.poll(() => page.evaluate(() => !window.fixture.active?.audio.paused)).toBe(true);
}

test('legacy 10-turn chat plays native media, seeks, retains 3× and downloads the same audio', async ({ page }) => {
  await open(page, 'legacy=1&turns=10&seconds=80');
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await expand(page);
  await expect(page.locator('.duration')).toHaveText('1:20');
  await page.getByLabel('播放倍速').selectOption('3');
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.playbackRate)).toBe(3);
  await seek(page, 17);
  await page.locator('.ahead10').click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.currentTime ?? 0)).toBeGreaterThan(26);
  await page.locator('.back10').click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.currentTime ?? 0)).toBeLessThan(25);
  await page.locator('.main-play').click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.paused)).toBe(true);
  await page.locator('.main-play').click();
  await active(page, 'alpha-a1');
  const download = page.waitForEvent('download');
  await page.locator('.download').click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe('ChatGPT-回答-1.wav');
  const localFile = await saved.path();
  expect(localFile).not.toBeNull();
  const original = await page.request.get('/backend-api/synthesize?seconds=80');
  expect((await readFile(localFile!)).equals(await original.body())).toBe(true);
  await page.locator('.next').click();
  await active(page, 'alpha-a2');
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.playbackRate)).toBe(3);
  expect(await page.evaluate(() => window.fixture.stats.overlap)).toBe(0);
});

test('MediaSource playback recovers the same bytes after a destructive native pause', async ({ page }) => {
  await open(page, 'turns=3&mse=1&destructive=1');
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await expand(page);
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.currentTime ?? 0)).toBeGreaterThan(0.4);
  await page.locator('.main-play').click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.hasAttribute('src'))).toBe(false);
  const saved = await page.getByRole('slider', { name: '播放进度' }).inputValue();
  await page.locator('.main-play').click();
  await expect(page.locator('.title small')).toHaveText(/0:0[12]/);
  expect(Number(saved)).toBeLessThan(1.5);
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  expect(await page.evaluate(() => window.fixture.stats.overlap)).toBe(0);
});

test('continuous mode advances only from native end and waits for a generating answer', async ({ page }) => {
  await open(page, 'turns=3&seconds=12&generating=1&graph=1');
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await page.locator('.main-play').click();
  await expect(page.locator('.main-play')).toHaveAttribute('aria-label', '播放');
  await page.evaluate(() => window.fixture.finish());
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  await page.locator('.main-play').click();
  await active(page, 'alpha-a2');
  await page.evaluate(() => window.fixture.finish());
  await expect(page.locator('.title small')).toHaveText(/正在等待回答/);
  await page.evaluate(() => window.fixture.generate());
  await active(page, 'alpha-a3');
  await page.evaluate(() => window.fixture.finish());
  await expect(page.locator('.title small')).toHaveText(/当前分支末尾/);
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2', 'alpha-a3']);
});

test('autoplay rejection keeps the next track ready for a tap', async ({ page }) => {
  await open(page, 'turns=2&seconds=15');
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await page.evaluate(() => { window.fixture.blockNext(); window.fixture.finish(); });
  await expect(page.locator('.title small')).toHaveText(/一次点按/);
  await expect(page.locator('.title strong')).toContainText('2.');
  await page.locator('.main-play').click();
  await active(page, 'alpha-a2');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
});

test('user scroll and text selection suspend follow while audio and paragraph seeks continue', async ({ page }) => {
  await open(page, 'turns=2&long=1');
  await expand(page);
  await page.getByLabel('朗读跟随').selectOption('paragraph');
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await expect(page.locator('.duration')).toHaveText('10:26');
  await seek(page, 606);
  await expect.poll(() => page.evaluate(() => window.fixture.scroller.scrollTop)).toBeGreaterThan(2000);
  await page.evaluate(() => document.querySelector('.thread-scroll-container')?.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -20 })));
  await page.evaluate(() => { window.fixture.scroll(0); window.fixture.select('alpha-a1', 45); });
  await expect(page.getByRole('button', { name: '从此处附近朗读' })).toBeVisible();
  await page.getByRole('button', { name: '从此处附近朗读' }).click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.currentTime ?? 0)).toBeLessThan(400);
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.currentTime ?? 0)).toBeGreaterThan(200);
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  await page.locator('.return').click();
  await expect.poll(() => page.evaluate(() => window.fixture.scroller.scrollTop)).toBeGreaterThan(900);
});

test('verified native history indexes 125 turns and jumps to an unmounted old question', async ({ page }) => {
  await open(page, 'turns=125&virtual=1&reverse=1&graph=1');
  await page.locator('.toc-button').click();
  await expect(page.locator('.scope span')).toHaveText('当前分支 · 125 条问答');
  await expect(page.locator('.row')).toHaveCount(125);
  await expect(page.locator('.row-title').filter({ hasText: '不在当前分支' })).toHaveCount(0);
  await page.locator('.row').filter({ hasText: 'alpha 提问 3 如何' }).locator('.jump').click();
  await expect(page.locator('.sheet')).not.toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const element = document.querySelector('[data-chatgpt-search-message-ids="alpha-q3"]');
    return element && element.getBoundingClientRect().top > 0 && element.getBoundingClientRect().top < innerHeight;
  })).toBe(true);
});

test('native scrolling fills a paged 50-turn directory and remains explicit about coverage', async ({ page }) => {
  await open(page, 'turns=50&virtual=1&paged=1&reverse=1');
  await page.locator('.toc-button').click();
  await expect(page.locator('.scope span')).toContainText('可能还有历史');
  const start = await page.locator('.row').count();
  expect(start).toBeLessThan(50);
  await page.locator('.scan').click();
  await expect(page.locator('.row')).toHaveCount(50, { timeout: 15_000 });
  await expect(page.locator('.scope span')).toContainText('可能还有历史');
});

test('native menu starts an answer and a delayed old track cannot return after a switch', async ({ page }) => {
  const received: string[] = [];
  page.on('request', request => { if (request.url().includes('/synthesize')) received.push(new URL(request.url()).searchParams.get('message_id') ?? ''); });
  await open(page, 'turns=4&menu=1&gated-start=1');
  await chapter(page, 1);
  await expect(page.locator('.title small')).toContainText('载入原生音频');
  await chapter(page, 2);
  await active(page, 'alpha-a2');
  await page.evaluate(() => window.fixture.releaseStart());
  await expect.poll(() => page.evaluate(() => window.fixture.stats.requests)).toContain('alpha-a1');
  expect(received).toEqual(['alpha-a2']);
  expect(await page.evaluate(() => window.fixture.stats.overlap)).toBe(0);
});

test('native clicks and regeneration stay attached to the active branch only', async ({ page }) => {
  await open(page, 'turns=4&seconds=20&graph=1');
  await page.locator('[data-turn-key="alpha-turn1"]').getByRole('button', { name: 'Read aloud' }).click();
  await active(page, 'alpha-a2');
  await page.evaluate(() => window.fixture.replaceBranch(1));
  await expect(page.locator('.title small')).toContainText('分支已变化');
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.paused)).toBe(true);
  await chapter(page, 2);
  await active(page, 'alpha-a2-branch');
  expect(await page.evaluate(() => window.fixture.stats.overlap)).toBe(0);
});

test('inbox saves text and time marks, batches questions into an unsent draft and survives reload', async ({ page }) => {
  await open(page, 'turns=5&seconds=40');
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await expand(page);
  await seek(page, 5);
  await page.evaluate(() => window.fixture.select('alpha-a1', 1));
  await page.getByRole('button', { name: '暂存选中文字' }).click();
  await expect(page.locator('.inbox-button')).toHaveText('暂存 1');
  await page.locator('.mark').click();
  await expect(page.locator('.inbox-button')).toHaveText('暂存 2');
  expect(await page.evaluate(() => window.fixture.active?.audio.paused)).toBe(false);
  await page.locator('.inbox-button').click();
  await expect(page.locator('.inbox-card')).toHaveCount(2);
  await page.locator('.inbox-card').filter({ hasText: '第 2 段' }).locator('textarea').fill('这段能展开吗？');
  await page.reload();
  await page.locator('.inbox-button').click();
  await expect(page.locator('.inbox-card')).toHaveCount(2);
  await expect(page.locator('.inbox-card').filter({ hasText: '第 2 段' }).locator('textarea')).toHaveValue('这段能展开吗？');
  await page.getByRole('button', { name: '全选' }).click();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { window.fixtureCopied = value; } } });
    (document.querySelector('#prompt-textarea') as HTMLTextAreaElement).value = '现有草稿';
  });
  await page.getByRole('button', { name: '复制问题' }).click();
  expect(await page.evaluate(() => window.fixtureCopied)).toContain('这段能展开吗？');
  await page.getByRole('button', { name: '填入输入框' }).click();
  await expect(page.locator('#prompt-textarea')).toHaveValue(/现有草稿[\s\S]*这段能展开吗/);
  expect(await page.evaluate(() => window.fixture.stats.submitted)).toBe(0);
  await page.evaluate(() => window.fixture.navigate('beta'));
  await expect(page.locator('.inbox-button')).toHaveText('暂存');
  await page.locator('header').first().click();
  await page.locator('.toc-button').click();
  await expect(page.locator('.row-title').first()).toContainText('beta');
  await expect(page.locator('.row-title').filter({ hasText: 'alpha' })).toHaveCount(0);
});

test('supports narrow and landscape layouts, dark mode, composer focus and browser Back', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await open(page, 'turns=4');
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await expand(page);
  await expect(page.locator('chatgpt-mobile-reader')).toHaveAttribute('data-dark', '');
  const geometry = await page.evaluate(() => {
    const shadow = document.querySelector('chatgpt-mobile-reader')!.shadowRoot!;
    const bar = shadow.querySelector('.bar')!.getBoundingClientRect();
    const editor = document.querySelector('#prompt-textarea')!.getBoundingClientRect();
    const compact = shadow.querySelector('.main-play')!.getBoundingClientRect();
    const header = document.querySelector('main header')!.getBoundingClientRect();
    return { width: bar.width, bottom: bar.bottom, top: bar.top, editorTop: editor.top, headerBottom: header.bottom, tap: compact.width };
  });
  expect(geometry.width).toBeLessThanOrEqual(320);
  expect(geometry.top).toBeGreaterThan(geometry.headerBottom);
  expect(geometry.top - geometry.headerBottom).toBeLessThan(16);
  expect(geometry.bottom).toBeLessThan(geometry.editorTop);
  expect(geometry.tap).toBeGreaterThanOrEqual(44);
  await page.locator('.toc-button').click();
  await expect(page.locator('.sheet')).toBeVisible();
  await page.goBack();
  await expect(page.locator('.sheet')).not.toBeVisible();
  await expect(page).toHaveURL(/\/c\/alpha/);
  await page.locator('#prompt-textarea').focus();
  await expect(page.locator('.bar')).toBeHidden();
  await page.locator('#prompt-textarea').blur();
  await expect(page.locator('.bar')).toBeVisible();
  await page.setViewportSize({ width: 740, height: 360 });
  await page.locator('#prompt-textarea').evaluate(node => { node.style.height = '185px'; });
  await expect.poll(async () => (await page.locator('.bar').boundingBox())!.y
    + (await page.locator('.bar').boundingBox())!.height - (await page.locator('#prompt-textarea').boundingBox())!.y).toBeLessThan(-4);
  await page.locator('#prompt-textarea').click();
  await expect(page.locator('#prompt-textarea')).toBeFocused();
  await page.locator('#prompt-textarea').blur();
  await page.locator('.inbox-button').click();
  await expect(page.locator('.sheet')).toBeVisible();
  const bounds = await page.locator('.sheet').boundingBox();
  expect(bounds?.height).toBeLessThanOrEqual(360);
});

for (const stacked of [false, true]) {
  test(`scrolling keeps controls closed; explicit input action preserves drafts in a ${stacked ? 'stacked' : 'positioned'} thread`, async ({ page }) => {
    await load(page, stacked ? 'turns=9&reverse=1&stacked=1' : 'turns=9', 'alpha');
    const header = page.locator('main header');
    const editor = page.locator('#prompt-textarea');
    const footer = stacked ? page.locator('#thread-bottom-container') : editor;
    const scroller = page.locator('.thread-scroll-container');
    await expect(header).toBeHidden();
    await expect(footer).toBeHidden();
    await expect(page.locator('.ball')).toBeVisible();
    const readingHeight = await scroller.evaluate(node => node.clientHeight);
    expect(readingHeight).toBe(await page.evaluate(() => innerHeight));
    await page.evaluate(() => window.fixture.scroll(0.5));
    const anchor = page.locator('[data-chatgpt-search-message-ids="alpha-a5"]');
    const anchorTop = (await anchor.boundingBox())!.y;
    for (const y of [8, 28, -28]) await swipeBody(page, y);
    await swipeBody(page, 10, 60);
    await swipeBody(page, 50, 0, true);
    await expect(header).toBeHidden();
    await expect(page.locator('.quick-menu')).toBeHidden();
    await expect(page.locator('.bar')).toBeHidden();
    await page.locator('.ball').tap();
    await expect(page.locator('.quick-menu')).toBeVisible();
    await expect(header).toBeHidden();
    await page.locator('.quick-ask').click();
    await expect(header).toBeVisible();
    await expect(footer).toBeVisible();
    await expect(editor).toBeFocused();
    expect(await scroller.evaluate(node => node.clientHeight)).toBeLessThan(readingHeight - 80);
    expect(Math.abs((await anchor.boundingBox())!.y - anchorTop)).toBeLessThan(3);
    await editor.fill('保留这个草稿');
    await editor.blur();
    await swipeBody(page, -28);
    await expect(editor).toBeVisible();
    await expect(page.locator('.bar')).toBeHidden();
    await page.locator('.ball').tap();
    await page.locator('.quick-ask').click();
    await expect(header).toBeHidden();
    await expect(footer).toBeHidden();
    await page.locator('.ball').tap();
    await page.locator('.quick-ask').click();
    await expect(editor).toHaveValue('保留这个草稿');
    expect(await page.evaluate(() => window.fixture.stats.submitted)).toBe(0);
    await page.evaluate(() => window.fixture.navigate('beta'));
    await expect(header).toBeHidden();
    await page.evaluate(() => history.pushState({}, '', '/'));
    await expect(header).toBeVisible();
    await expect(editor).toBeVisible();
  });
}

test('explicit input action reveals the ProseMirror overlay without swipe side effects', async ({ page }) => {
  await load(page, 'turns=9&overlay-composer=1', 'alpha', `
    document.addEventListener('DOMContentLoaded', () => document.querySelector('[role="textbox"]')?.focus());
  `);
  const header = page.locator('main header');
  const overlay = page.locator('.composer-overlay');
  const editor = page.getByRole('textbox', { name: '询问 ChatGPT' });
  await expect(header).toBeHidden();
  await expect(overlay).toBeHidden();
  await swipeBody(page, 28);
  await expect(overlay).toBeHidden();
  await page.locator('.ball').tap();
  await page.locator('.quick-ask').click();
  await expect(header).toBeVisible();
  await expect(overlay).toBeVisible();
  await editor.fill('保留草稿');
  await editor.blur();
  await page.locator('.ball').tap();
  await page.locator('.quick-ask').click();
  await expect(header).toBeHidden();
  await expect(overlay).toBeHidden();
  await page.locator('.ball').tap();
  await page.locator('.quick-ask').click();
  await expect(editor).toHaveText('保留草稿');
  expect(await page.evaluate(() => window.fixture.stats.submitted)).toBe(0);
});

test('immersive reading preserves continuous playback and can be turned off', async ({ page }) => {
  await load(page, 'turns=4&seconds=24', 'alpha');
  await page.locator('.ball').tap();
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 2);
  await active(page, 'alpha-a2');
  await swipeBody(page, -28);
  await expect(page.locator('main header')).toBeHidden();
  await expect(page.locator('.ball')).toHaveAttribute('data-state', 'active');
  await page.evaluate(() => window.fixture.finish());
  await expect.poll(() => page.evaluate(() => window.fixture.stats.plays.at(-1))).toBe('alpha-a3');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a2', 'alpha-a3']);
  expect(await page.evaluate(() => window.fixture.stats.overlap)).toBe(0);
  await expect(page.locator('main header')).toBeHidden();

  await page.locator('.ball').tap();
  await active(page, 'alpha-a3');
  await expand(page);
  await page.getByLabel('沉浸阅读', { exact: true }).uncheck();
  await page.reload();
  await expect(page.locator('main header')).toBeVisible();
  await expect(page.locator('.bar')).toBeVisible();
  await swipeBody(page, -28);
  await expect(page.locator('main header')).toBeVisible();
});


const streamedFetch = `
  const originalFetch = window.fetch;
  window.fetch = function (input, init) {
    if (!String(input).startsWith('/backend-api/synthesize')) return originalFetch.call(this, input, init);
    if (window.fixtureSpeech) {
      window.fixtureSpeech.count++;
      throw new Error('Fixture expected the original speech request only');
    }
    const bytes = new Uint8Array(44 + 8000 * 2 * 8);
    const asText = (offset, text) => bytes.set(new TextEncoder().encode(text), offset);
    const header = new DataView(bytes.buffer);
    asText(0, 'RIFF');
    header.setUint32(4, bytes.length - 8, true);
    asText(8, 'WAVEfmt ');
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true);
    header.setUint16(22, 1, true);
    header.setUint32(24, 8000, true);
    header.setUint32(28, 16000, true);
    header.setUint16(32, 2, true);
    header.setUint16(34, 16, true);
    asText(36, 'data');
    header.setUint32(40, bytes.length - 44, true);
    let stream, part = 0;
    const response = new Response(new ReadableStream({ start: controller => { stream = controller; } }),
      { headers: { 'Content-Length': String(bytes.length), 'Content-Type': 'audio/wav' } });
    window.fixtureSpeech = { count: 1, aborted: false, step: () => {
      const start = Math.floor(bytes.length * part / 3);
      const end = Math.floor(bytes.length * (++part) / 3);
      stream.enqueue(bytes.slice(start, end));
      if (part === 3) stream.close();
    } };
    init.signal.addEventListener('abort', () => {
      window.fixtureSpeech.aborted = true;
      if (part < 3) stream.error(new DOMException('Native request aborted', 'AbortError'));
    });
    return Promise.resolve(response);
  };
`;

test('a progressing native response lasts beyond a minute without cancellation or redundant requests', async ({ page }) => {
  await page.clock.install();
  await open(page, 'turns=3', 'alpha', streamedFetch);
  await chapter(page, 1);
  await expect.poll(() => page.evaluate(() => Boolean(window.fixtureSpeech))).toBe(true);
  await page.evaluate(() => window.fixtureSpeech?.step());
  await page.clock.fastForward(59_000);
  await page.evaluate(() => window.fixtureSpeech?.step());
  await page.clock.fastForward(59_000);
  expect(await page.evaluate(() => window.fixtureSpeech?.aborted)).toBe(false);
  await page.evaluate(() => window.fixtureSpeech?.step());
  await active(page, 'alpha-a1');
  await expand(page);
  await expect(page.locator('.download')).toBeEnabled();
  await expect(page.locator('.duration')).toHaveText('0:08');
  expect(await page.evaluate(() => window.fixtureSpeech?.count)).toBe(1);
});

test('the retention idle deadline releases the copy while leaving the native response playable', async ({ page }) => {
  await page.clock.install();
  await open(page, 'turns=3', 'alpha', streamedFetch);
  await chapter(page, 1);
  await expect.poll(() => page.evaluate(() => Boolean(window.fixtureSpeech))).toBe(true);
  await page.clock.fastForward(61_000);
  expect(await page.evaluate(() => window.fixtureSpeech?.aborted)).toBe(false);
  await page.evaluate(() => {
    window.fixtureSpeech?.step();
    window.fixtureSpeech?.step();
    window.fixtureSpeech?.step();
  });
  await active(page, 'alpha-a1');
  expect(await page.evaluate(() => window.fixtureSpeech?.count)).toBe(1);
});

const brokenCopy = `
  const originalFetch = window.fetch;
  window.fetch = async function (input, init) {
    const response = await originalFetch.call(this, input, init);
    if (String(input).includes('message_id=alpha-a1')) {
      response.clone = () => new Response('partial', { headers: { 'Content-Length': '100', 'Content-Type': 'audio/wav' } });
    }
    return response;
  };
`;

test('a short transport never advances silently and retries the native request only once', async ({ page }) => {
  await open(page, 'turns=3&seconds=5', 'alpha', brokenCopy);
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await page.evaluate(() => window.fixture.finish());
  await expect.poll(() => page.evaluate(() => window.fixture.stats.requests.length)).toBe(2);
  await expect(page.locator('.retry')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.title small')).toHaveText(/可能提前结束|未能定位到保存位置/);
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a1']);
  await page.locator('.next').click();
  await active(page, 'alpha-a2');
});

test('buffers without advancing, then rebuilds after an unexpected native source loss', async ({ page }) => {
  await open(page, 'turns=3&seconds=45&destructive=1');
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await seek(page, 14);
  await page.evaluate(() => {
    window.fixture.active?.audio.dispatchEvent(new Event('waiting'));
    window.fixture.active?.audio.pause();
  });
  await expect.poll(async () => {
    const content = await page.locator('.position').textContent();
    return Number(content?.split(':').at(-1) ?? 0);
  }).toBeGreaterThanOrEqual(15);
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  expect(await page.evaluate(() => window.fixture.stats.overlap)).toBe(0);
  await page.locator('.next').click();
  await active(page, 'alpha-a2');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
});

test('inbox returns to the quote, supports selection deletion and appends to contenteditable drafts', async ({ page }) => {
  await open(page, 'turns=5');
  await page.evaluate(() => {
    const textarea = document.querySelector('#prompt-textarea')!;
    const editor = document.createElement('div');
    editor.id = 'prompt-textarea';
    editor.contentEditable = 'true';
    editor.textContent = '已有的正文';
    textarea.replaceWith(editor);
    window.fixture.select('alpha-a1', 0);
  });
  await page.getByRole('button', { name: '暂存选中文字' }).click();
  await page.evaluate(() => window.fixture.scroll(1));
  await page.locator('.inbox-button').click();
  await page.getByRole('button', { name: '返回原文' }).click();
  await expect.poll(() => page.evaluate(() => window.fixture.scroller.scrollTop)).toBeLessThan(180);
  await page.locator('.inbox-button').click();
  await page.getByRole('button', { name: '全选' }).click();
  await page.getByRole('button', { name: '填入输入框' }).click();
  await expect(page.locator('#prompt-textarea')).toHaveText(/已有的正文[^]*第 1 段/);
  await page.locator('#prompt-textarea').blur();
  await page.locator('.inbox-button').click();
  await page.getByRole('button', { name: '删除所选' }).click();
  await expect(page.locator('.inbox-card')).toHaveCount(0);
  expect(await page.evaluate(() => window.fixture.stats.submitted)).toBe(0);
});


test('continuous playback preserves a virtual next track while the reader browses elsewhere', async ({ page }) => {
  await open(page, 'turns=125&virtual=1&reverse=1&graph=1&seconds=25');
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await page.evaluate(() => {
    window.fixture.scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 40 }));
    window.fixture.scroll(1);
  });
  await expect(page.locator('[data-chatgpt-search-message-ids="alpha-a2"]')).toHaveCount(0);
  await page.evaluate(() => window.fixture.finish());
  await expect(page.locator('.title small')).toContainText('下一条尚未挂载');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  await page.locator('.retry').click();
  await active(page, 'alpha-a2');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
});

test.describe('localized interface', () => {
  test.use({ locale: 'ja-JP' });

  test('follows the browser and switches live while retaining playback and notes', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 670 });
    await open(page, 'turns=4&seconds=60');
    const host = page.locator('chatgpt-mobile-reader');
    await expect(host).toHaveAttribute('lang', 'ja');
    await page.getByRole('button', { name: '目次', exact: true }).click();
    await page.getByRole('button', { name: '第 1 件を読み上げ' }).click();
    await expect(page.locator('.main-play')).toHaveAttribute('aria-label', '一時停止');
    await expand(page);
    await page.getByLabel('表示言語').selectOption('en');
    await expect(host).toHaveAttribute('lang', 'en');
    await expect(page.locator('.main-play')).toHaveAttribute('aria-label', 'Pause');
    await page.getByRole('slider', { name: 'Playback position' }).fill('9');
    await page.getByRole('button', { name: 'Mark', exact: true }).click();
    await page.getByRole('button', { name: 'Inbox 1', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Reading inbox' })).toBeVisible();
    await page.locator('.inbox-card textarea').fill('Keep this original note');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByLabel('Interface language').selectOption('zh-TW');
    await expect(host).toHaveAttribute('lang', 'zh-TW');
    await expect(page.locator('.main-play')).toHaveAttribute('aria-label', '暫停');
    expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
    await page.reload();
    await expect(host).toHaveAttribute('lang', 'zh-TW');
    await page.getByRole('button', { name: '暫存 1', exact: true }).click();
    await expect(page.getByRole('heading', { name: '閱讀暫存' })).toBeVisible();
    await expect(page.locator('.inbox-card textarea')).toHaveValue('Keep this original note');
    await page.getByRole('button', { name: '關閉', exact: true }).click();
    await expand(page);
    await page.getByLabel('介面語言').selectOption('auto');
    await expect(host).toHaveAttribute('lang', 'ja');
  });
});

test('interface text shrinks while tap targets and the original page retain their size', async ({ page }) => {
  await open(page, 'turns=3');
  await expand(page);
  const getSize = (selector: string) => page.locator(selector).evaluate(node => Number.parseFloat(getComputedStyle(node).fontSize));
  const pageSize = await getSize('main header');
  const titleSize = await getSize('.title strong');
  await page.getByLabel('界面字号').selectOption('80');
  await expect.poll(() => getSize('.title strong')).toBeLessThan(titleSize);
  expect(await getSize('main header')).toBe(pageSize);
  expect((await page.locator('.main-play').boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await page.reload();
  await expand(page);
  await expect(page.getByLabel('界面字号')).toHaveValue('80');
  await expect.poll(() => getSize('.title strong')).toBeCloseTo(titleSize * 0.8, 1);
});

async function setSleepTimer(page: Page, mode: 'immediate' | 'finish', minutes = 30): Promise<void> {
  await expand(page);
  const details = page.locator('.sleep-timer');
  if ((await details.getAttribute('open')) === null) await details.locator('summary').click();
  await page.getByLabel('分钟数').fill(String(minutes));
  await page.getByLabel('到点后').selectOption(mode);
  await page.getByRole('button', { name: '开始定时' }).click();
  await expect(page.locator('.timer-summary')).toContainText('定时剩余');
}

test('an immediate sleep timer pauses at the saved position and allows manual resume', async ({ page }) => {
  await page.clock.install();
  await open(page, 'turns=3&seconds=75');
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await seek(page, 16);
  await setSleepTimer(page, 'immediate');
  const now = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(now + 30 * 60_000);
  await expect(page.locator('.timer-summary')).toHaveText('定时已停止播放');
  const position = await page.evaluate(() => window.fixture.active?.audio.currentTime ?? 0);
  expect(position).toBeGreaterThanOrEqual(16);
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.paused)).toBe(true);
  await page.locator('.main-play').click();
  await active(page, 'alpha-a1');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
});

test('finish mode continues the reply playing at expiry and blocks the next reply', async ({ page }) => {
  await page.clock.install();
  await open(page, 'turns=4&seconds=60');
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await setSleepTimer(page, 'finish');
  await page.evaluate(() => window.fixture.finish());
  await active(page, 'alpha-a2');
  const now = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(now + 30 * 60_000);
  await expect(page.locator('.timer-summary')).toContainText('正在播完当前回复');
  expect(await page.evaluate(() => window.fixture.active?.audio.paused)).toBe(false);
  await page.evaluate(() => window.fixture.finish());
  await expect(page.locator('.timer-summary')).toHaveText('定时已停止播放');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
  await page.locator('.next').click();
  await active(page, 'alpha-a3');
});

test('sleep timer cancellation and invalid minutes leave continuous playback available', async ({ page }) => {
  await page.clock.install();
  await open(page, 'turns=3&seconds=60');
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await setSleepTimer(page, 'immediate', 1);
  await page.getByRole('button', { name: '取消定时' }).click();
  await page.getByLabel('分钟数').fill('0');
  await page.getByRole('button', { name: '开始定时' }).click();
  await expect(page.locator('.timer-error')).toHaveText('请输入 1 到 720 的整数。');
  const now = await page.evaluate(() => Date.now());
  await page.clock.setSystemTime(now + 60_000);
  await page.evaluate(() => window.fixture.finish());
  await active(page, 'alpha-a2');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
});

async function promptAtTop(page: Page, number: number): Promise<void> {
  await expect.poll(() => page.evaluate(expected => {
    const selector = '[data-chatgpt-search-message-ids="alpha-q' + expected + '"]';
    const prompt = document.querySelector(selector);
    if (!prompt) return -1;
    const bar = document.querySelector('chatgpt-mobile-reader')!.shadowRoot!.querySelector('.bar')!;
    return prompt.getBoundingClientRect().top - bar.getBoundingClientRect().bottom;
  }, number), { timeout: 12_000 }).toBeCloseTo(8, -1);
}

async function navigationBar(page: Page): Promise<void> {
  if (await page.locator('.reading-navigation').isHidden()) await page.locator('.navigation-toggle').click();
  await expect(page.locator('.reading-navigation')).toBeVisible();
}

test('question jump buttons follow the viewport without reopening audio or the directory', async ({ page }) => {
  await open(page, 'turns=9&seconds=75');
  await chapter(page, 3);
  await active(page, 'alpha-a3');
  await navigationBar(page);
  await page.evaluate(() => {
    const prompt = document.querySelector('[data-chatgpt-search-message-ids="alpha-q4"]')!;
    const bar = document.querySelector('chatgpt-mobile-reader')!.shadowRoot!.querySelector('.bar')!;
    prompt.scrollIntoView({ block: 'start', behavior: 'instant' });
    window.fixture.scroller.scrollTop += prompt.getBoundingClientRect().top - bar.getBoundingClientRect().bottom - 8;
  });
  await page.getByRole('button', { name: '下一问', exact: true }).click();
  await promptAtTop(page, 5);
  await page.getByRole('button', { name: '上一问', exact: true }).click();
  await promptAtTop(page, 4);
  await page.getByRole('button', { name: '上一问', exact: true }).click();
  await promptAtTop(page, 3);
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a3']);
  expect(await page.evaluate(() => window.fixture.active?.audio.paused)).toBe(false);
  await expect(page.locator('.sheet')).not.toBeVisible();
});

test('previous question waits across the native history boundary and finds the adjacent prompt', async ({ page }) => {
  await open(page, 'turns=70&virtual=1&local-index=1&paged=1&reverse=1&page-delay=700');
  await navigationBar(page);
  await page.evaluate(() => window.fixture.scroll(0));
  await page.getByRole('button', { name: '上一问', exact: true }).click();
  // Fifteen turns were loaded initially (56 through 70).
  await promptAtTop(page, 55);
  await page.getByRole('button', { name: '下一问', exact: true }).click();
  await promptAtTop(page, 56);
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual([]);
});

test('start and end use native scroll boundaries even with an incomplete directory', async ({ page }) => {
  await open(page, 'turns=72&virtual=1&local-index=1&paged=1&reverse=1&page-delay=500');
  await navigationBar(page);
  await page.getByRole('button', { name: '开头', exact: true }).click();
  await expect(page.locator('.navigation-progress')).toBeVisible();
  await expect(page.locator('[data-chatgpt-search-message-ids="alpha-q1"]')).toHaveCount(1, { timeout: 12_000 });
  await expect(page.locator('.navigation-progress')).toBeHidden({ timeout: 12_000 });
  await expect(page.locator('.toast')).toHaveText('已到当前可加载的开头。');
  await page.getByRole('button', { name: '末尾', exact: true }).click();
  await expect(page.locator('[data-chatgpt-search-message-ids="alpha-q72"]')).toHaveCount(1);
  await expect(page.locator('.toast')).toHaveText('已到对话末尾。');
  expect(await page.evaluate(() => Math.abs(window.fixture.scroller.scrollTop))).toBeLessThan(2);
});

test('a DOM-only scan stitches overlapping windows with recycled ordinals and restores the reader', async ({ page }) => {
  await open(page, 'turns=125&virtual=1&local-index=1&paged=1&reverse=1&window-delay=145');
  await page.locator('.toc-button').click();
  expect(await page.locator('.row').count()).toBeLessThan(125);
  await page.locator('.scan').click();
  await expect(page.locator('.row')).toHaveCount(125, { timeout: 20_000 });
  await expect(page.locator('.row-title').first()).toContainText('alpha 提问 1 ');
  await expect(page.locator('.row-title').last()).toContainText('alpha 提问 125 ');
  await expect(page.locator('.scope span')).toContainText('可能还有历史');
  await expect(page.locator('.scan')).toHaveText('扫描历史');
  expect(await page.evaluate(() => Math.abs(window.fixture.scroller.scrollTop))).toBeLessThan(4);
});

test('native older cursor pages complete a directory while most turns remain unmounted', async ({ page }) => {
  const fetches: (string | null)[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/conversations/alpha/messages')) fetches.push(url.searchParams.get('before'));
  });
  await open(page, 'turns=84&virtual=1&local-index=1&paged=1&page-api=1&page-delay=420');
  await navigationBar(page);
  await page.getByRole('button', { name: '开头', exact: true }).click();
  await expect(page.locator('.navigation-progress')).toBeHidden({ timeout: 12_000 });
  expect(await page.locator('article[data-turn-key]').count()).toBeLessThan(20);
  await page.locator('.toc-button').click();
  await expect(page.locator('.scope span')).toHaveText('当前分支 · 84 条问答');
  await expect(page.locator('.row')).toHaveCount(84);
  expect(fetches).toEqual([null, '69', '52', '35', '18', '1']);
});

test('half-size controls and directory rows take less space and keep the play button reachable', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 860 });
  await open(page, 'turns=14');
  await expand(page);
  const size = (selector: string) => page.locator(selector).evaluate(node => Number.parseFloat(getComputedStyle(node).fontSize));
  const title = await size('.title strong');
  const header = await size('main header');
  const panelHeight = (await page.locator('.bar').boundingBox())!.height;
  await page.locator('.toc-button').click();
  const rowHeight = (await page.locator('.row').first().boundingBox())!.height;
  await page.getByRole('button', { name: '关闭', exact: true }).click();

  await page.getByLabel('界面字号').selectOption('50');
  await expect.poll(() => size('.title strong')).toBeCloseTo(title / 2, 1);
  expect(await size('main header')).toBe(header);
  expect((await page.locator('.bar').boundingBox())!.height).toBeLessThan(panelHeight * 0.85);
  expect((await page.locator('.main-play').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.locator('.toc-button').click();
  expect((await page.locator('.row').first().boundingBox())!.height).toBeLessThan(rowHeight * 0.85);
  await page.reload();
  await expand(page);
  await expect(page.getByLabel('界面字号')).toHaveValue('50');
});

test('cancelling edge navigation prevents the script from pinning after a pending page loads', async ({ page }) => {
  await open(page, 'turns=70&virtual=1&local-index=1&paged=1&reverse=1&page-api=1&page-delay=1000');
  await navigationBar(page);
  await page.getByRole('button', { name: '开头', exact: true }).click();
  await expect(page.locator('.navigation-progress')).toBeVisible();
  await page.getByRole('button', { name: '停止定位', exact: true }).click();
  await expect(page.locator('.navigation-progress')).toBeHidden();
  await expect.poll(() => page.evaluate(() => {
    const scroller = window.fixture.scroller;
    return scroller.scrollHeight - scroller.clientHeight + scroller.scrollTop;
  }), { timeout: 5_000 }).toBeGreaterThan(1_000);
  expect(await page.evaluate(() => window.fixture.stats.history)).toEqual([null, 55]);
});

for (const event of ['pause', 'ended']) {
  test(`continuous mode survives ChatGPT clearing the finished audio in its earlier ${event} listener`, async ({ page }) => {
    await open(page, 'turns=4&seconds=10&clear-at-end=' + event);
    await expand(page);
    await page.locator('.mode').click();
    await chapter(page, 1);
    await active(page, 'alpha-a1');
    await page.evaluate(() => window.fixture.finish());
    await active(page, 'alpha-a2');
    expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
  });
}

test('continuous mode finds the very next reply when the sparse index has a gap', async ({ page }) => {
  await open(page, 'turns=30&virtual=1&window-size=1&seconds=20');
  await expand(page);
  await page.locator('.mode').click();
  await page.evaluate(() => window.fixture.scroll(0));
  await expect(page.locator('[data-chatgpt-search-message-ids="alpha-q1"]')).toHaveCount(1);
  await page.locator('.toc-button').click();
  await page.locator('.row').filter({ hasText: 'alpha 提问 1 如何' }).locator('.row-play').click();
  await active(page, 'alpha-a1');
  await expect(page.locator('[data-chatgpt-search-message-ids="alpha-q2"]')).toHaveCount(0);
  await page.evaluate(() => window.fixture.finish());
  await active(page, 'alpha-a2');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
});

test('an ended stream can finish verification while the retained copy catches up', async ({ page }) => {
  await open(page, 'turns=3&mse=1', 'alpha', `
    const originalFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      const url = new URL(typeof input === 'string' ? input : input.url, location.href);
      if (url.searchParams.get('message_id') !== 'alpha-a1') return response;
      const clone = response.clone.bind(response);
      response.clone = () => {
        const copy = clone();
        return new Response(new ReadableStream({
          async start(controller) {
            const bytes = new Uint8Array(await copy.arrayBuffer());
            window.fixtureReleaseCopy = () => { controller.enqueue(bytes); controller.close(); };
          }
        }), { headers: copy.headers });
      };
      return response;
    };
  `);
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await expect.poll(() => page.evaluate(() => Boolean(window.fixtureReleaseCopy))).toBe(true);
  await page.evaluate(() => window.fixture.finish());
  await expect(page.locator('.title small')).toContainText('确认朗读结束');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  await page.evaluate(() => window.fixtureReleaseCopy?.());
  await active(page, 'alpha-a2');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
});

test('enabling continuous mode on a completed reply starts the next one', async ({ page }) => {
  await open(page, 'turns=3&seconds=10');
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await page.evaluate(() => window.fixture.finish());
  await expect(page.locator('.title small')).toContainText('朗读结束');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  await expand(page);
  await page.locator('.mode').click();
  await active(page, 'alpha-a2');
  await expect(page.locator('.title small')).toContainText('连续朗读');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
});

test('continuous mode leaves the generation wait if the next reply was cancelled', async ({ page }) => {
  await open(page, 'turns=2&generating=1&seconds=10');
  await expand(page);
  await page.locator('.mode').click();
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await page.evaluate(() => window.fixture.finish());
  await expect(page.locator('.title small')).toContainText('正在等待回答');
  await page.evaluate(() => {
    document.querySelector('[data-chatgpt-search-message-ids="alpha-a2"]')?.setAttribute('data-talvt-turn-state', 'cancelled');
    document.querySelector('[data-testid="stop-button"]')?.remove();
  });
  await expect(page.locator('.title small')).toContainText('缺少相邻回答');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
});

test('the player floats on either edge and remembers its position while playback continues', async ({ page }) => {
  await open(page, 'turns=4&seconds=20');
  await chapter(page, 1);
  await active(page, 'alpha-a1');
  await page.locator('.minimize').tap();
  await expect(page.locator('.bar')).toBeHidden();
  const ball = page.locator('.ball');
  await expect(ball).toHaveAttribute('data-state', 'active');
  await expect(ball).toHaveAttribute('data-side', 'right');
  const initial = (await ball.boundingBox())!;
  await page.mouse.move(initial.x + initial.width / 2, initial.y + initial.height / 2);
  await page.mouse.down();
  await page.mouse.move(25, initial.y + 140, { steps: 8 });
  await page.mouse.up();
  await expect(ball).toHaveAttribute('data-side', 'left');
  const moved = (await ball.boundingBox())!;
  expect(moved.x).toBeLessThan(16);
  expect(moved.y - initial.y).toBeGreaterThan(65);
  await expect(page.locator('.bar')).toBeHidden();
  expect(await page.evaluate(() => window.fixture.active?.audio.paused)).toBe(false);
  await ball.tap();
  await expect(ball).toBeVisible();
  await expect(page.locator('.quick-menu')).toBeVisible();
  await page.locator('.quick-more').click();
  await active(page, 'alpha-a1');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  await page.locator('.minimize').tap();
  await page.reload();
  await expect(ball).toHaveAttribute('data-side', 'left');
  await expect(ball).toBeVisible();
  expect((await ball.boundingBox())!.y).toBeCloseTo(moved.y, 0);
  await expect(page.locator('.bar')).toBeHidden();
  await ball.tap();
  await expect(page.locator('.quick-menu')).toBeVisible();
  await expect(page.locator('.bar')).toBeHidden();
});
