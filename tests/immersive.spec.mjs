import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const script = await readFile(new URL('../dist/chatgpt-mobile-reader.user.js', import.meta.url), 'utf8');
const fixture = await readFile(new URL('../fixtures/chat.html', import.meta.url), 'utf8');

async function open(page, { immersive = false, before = '', after = '' } = {}) {
  await page.route('**/c/alpha*', route => route.fulfill({
    contentType: 'text/html',
    body: fixture.replace('  thread(conversation);', () => '  thread(conversation);\n' + after),
  }));
  await page.addInitScript({ content: 'localStorage.setItem("chatgpt-mobile-reader:v1:settings",' +
    JSON.stringify(JSON.stringify({ immersive, follow: 'off' })) + ');\n' + before + '\n' + script });
  await page.goto('/c/alpha?turns=4&seconds=24');
  await expect(page.locator('.toc-button')).toBeAttached();
}
async function expand(page) {
  if (await page.locator('.bar').isHidden()) {
    if (await page.locator('.quick-menu').isHidden()) await page.locator('.ball').tap();
    await page.locator('.quick-more').click();
  }
  if (await page.locator('.expanded').isHidden()) await page.locator('.compact .title').click();
}

test('manual immersion enters native fullscreen and exits without restarting native audio', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Read aloud', exact: true }).first().click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.paused)).toBe(false);
  await expand(page);
  await page.getByLabel('沉浸阅读', { exact: true }).check();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === document.documentElement)).toBe(true);
  await expect(page.locator('main header')).toBeHidden();
  await expect(page.locator('.draft')).toBeHidden();
  await expect(page.locator('.ball')).toBeVisible();
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  expect(await page.evaluate(() => window.fixture.active.audio.paused)).toBe(false);

  await expand(page);
  await page.getByRole('button', { name: '退出全屏', exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await page.getByRole('button', { name: '全屏阅读', exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement === document.documentElement)).toBe(true);
  await expand(page);
  await page.getByLabel('沉浸阅读', { exact: true }).uncheck();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(page.locator('main header')).toBeVisible();
  await expect(page.locator('.draft')).toBeVisible();
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
});

test('browser fullscreen rejection retains page immersion and permits an explicit retry', async ({ page }) => {
  await open(page, { before: `
    window.fullscreenAttempts = 0;
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
    Element.prototype.requestFullscreen = function() {
      window.fullscreenAttempts++;
      return Promise.reject(new DOMException('Controlled rejection', 'NotAllowedError'));
    };
  ` });
  await expand(page);
  await page.getByLabel('沉浸阅读', { exact: true }).check();
  await expect(page.locator('main header')).toBeHidden();
  await expect(page.getByText('浏览器未允许全屏，页面沉浸已开启。可再次点「全屏阅读」。', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.fullscreenAttempts)).toBe(1);
  expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expand(page);
  await page.getByRole('button', { name: '全屏阅读', exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.fullscreenAttempts)).toBe(2);
});

test('a pending fullscreen response cannot reenter after immersion was switched off', async ({ page }) => {
  await open(page, { before: `
    let full = null;
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => full });
    Element.prototype.requestFullscreen = function() {
      return new Promise(resolve => { window.releaseFullscreen = () => { full = this; resolve(); }; });
    };
    document.exitFullscreen = async () => { full = null; document.dispatchEvent(new Event('fullscreenchange')); };
  ` });
  await expand(page);
  await page.getByLabel('沉浸阅读', { exact: true }).check();
  await expand(page);
  await page.getByLabel('沉浸阅读', { exact: true }).uncheck();
  await page.evaluate(() => window.releaseFullscreen());
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(page.locator('main header')).toBeVisible();
  await expect(page.getByLabel('沉浸阅读', { exact: true })).not.toBeChecked();
});

test('immersion clears conversation masks and empty top fades, then restores site styling', async ({ page }) => {
  await open(page, { immersive: true, after: `
    scroller.style.maskImage = 'linear-gradient(transparent, black 70px)';
    feed.dataset.railChatTranscript = '';
    feed.style.maskImage = 'linear-gradient(transparent, black 70px)';
    const main = document.querySelector('main');
    main.style.maskImage = 'linear-gradient(transparent, black 70px)';
    const fade = document.createElement('div');
    fade.id = 'fixture-top-fade';
    fade.style.cssText = 'pointer-events:none;position:fixed;inset:0 0 auto;height:80px;background-image:linear-gradient(black,transparent);z-index:20';
    scroller.after(fade);
    const code = document.createElement('pre');
    code.id = 'fixture-content-gradient';
    code.textContent = 'sample code';
    code.style.backgroundImage = 'linear-gradient(red,blue)';
    feed.firstElementChild.append(code);
  ` });
  await expect(page.locator('.ball')).toBeVisible();
  await expect.poll(() => page.locator('.thread-scroll-container').evaluate(el => getComputedStyle(el).maskImage)).toBe('none');
  await expect.poll(() => page.locator('main').evaluate(el => getComputedStyle(el).maskImage)).toBe('none');
  await expect.poll(() => page.locator('.feed').evaluate(el => getComputedStyle(el).maskImage)).toBe('none');
  await expect(page.locator('#fixture-top-fade')).toBeHidden();
  expect(await page.locator('#fixture-content-gradient').evaluate(el => getComputedStyle(el).backgroundImage)).toContain('gradient');
  await page.evaluate(() => dispatchEvent(new Event('pageshow')));
  await expect(page.locator('#fixture-top-fade')).toBeHidden();
  await expand(page);
  await page.getByLabel('沉浸阅读', { exact: true }).uncheck();
  await expect.poll(() => page.locator('.thread-scroll-container').evaluate(el => getComputedStyle(el).maskImage)).toContain('gradient');
  await expect(page.locator('#fixture-top-fade')).toBeVisible();
  expect(await page.evaluate(() => window.fixture.stats.submitted)).toBe(0);
});
