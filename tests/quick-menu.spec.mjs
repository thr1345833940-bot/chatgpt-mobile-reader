// Local acceptance fixtures. Visibility events model interruptions; they are not Android app switching.
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const script = await readFile(new URL('../dist/chatgpt-mobile-reader.user.js', import.meta.url), 'utf8');
const fixture = await readFile(new URL('../fixtures/chat.html', import.meta.url), 'utf8');

async function open(page, { settings = {}, before = '', after = '', query = 'turns=8&seconds=60' } = {}) {
  await page.route('**/c/alpha*', route => route.fulfill({ contentType: 'text/html',
    body: fixture.replace('  thread(conversation);', () => '  thread(conversation);\n' + after) }));
  await page.addInitScript({ content: 'if (!localStorage.getItem("chatgpt-mobile-reader:v1:settings")) localStorage.setItem("chatgpt-mobile-reader:v1:settings",' +
    JSON.stringify(JSON.stringify({ immersive: true, follow: 'off', ...settings })) + ');\n' + before + '\n' + script });
  await page.goto('/c/alpha?' + query);
  await expect(page.locator('.ball')).toBeVisible();
}

async function details(page) {
  if (await page.locator('.quick-menu').isHidden()) await page.locator('.ball').tap();
  await page.locator('.quick-more').click();
  await expect(page.locator('.expanded')).toBeVisible();
}

const fullscreenModel = `
  let full = null;
  window.fullscreenAttempts = 0;
  Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => full });
  Element.prototype.requestFullscreen = async function() {
    window.fullscreenAttempts++;
    full = this;
    document.dispatchEvent(new Event('fullscreenchange'));
  };
  document.exitFullscreen = async () => { full = null; document.dispatchEvent(new Event('fullscreenchange')); };
  window.background = hidden => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  };
`;

test('one ball tap opens quick actions; settings stay anchored and outside scrolling dismisses them', async ({ page }) => {
  await open(page, { settings: { fontScale: 50, ball: { side: 'right', fraction: 0.9 } } });
  await page.locator('.ball').tap();
  await expect(page.locator('.quick-menu')).toBeVisible();
  await expect(page.locator('.quick-menu')).toHaveAttribute('data-direction', 'up');
  await expect(page.locator('.bar')).toBeHidden();
  await expect(page.locator('main header')).toBeHidden();
  for (const action of await page.locator('.quick-menu button').all()) {
    expect((await action.boundingBox()).height).toBeGreaterThanOrEqual(44);
  }
  await details(page);
  const ball = await page.locator('.ball').boundingBox();
  const card = await page.locator('.bar').boundingBox();
  expect(Math.abs(card.x + card.width - ball.x - ball.width)).toBeLessThan(8);
  expect(card.y + card.height).toBeLessThan(ball.y);
  await page.getByLabel('播放倍速').selectOption('1.75');
  await page.locator('.thread-scroll-container').dispatchEvent('wheel', { deltaY: -80, bubbles: true });
  await expect(page.locator('.bar')).toBeHidden();
  await expect(page.locator('.quick-menu')).toBeHidden();
  await expect(page.locator('.ball')).toHaveAttribute('aria-expanded', 'false');
  await page.reload();
  await details(page);
  await expect(page.getByLabel('播放倍速')).toHaveValue('1.75');
});

for (const viewport of [{ width: 320, height: 640 }, { width: 740, height: 360 }, { width: 1100, height: 700 }]) {
  test(`quick actions and details fit ${viewport.width}×${viewport.height} on both edges`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await open(page, { settings: { fontScale: 130, ball: { side: 'left', fraction: 0.02 } } });
    for (const side of ['left', 'right']) {
      if (side === 'right') {
        const ball = await page.locator('.ball').boundingBox();
        await page.mouse.move(ball.x + 24, ball.y + 24);
        await page.mouse.down();
        await page.mouse.move(viewport.width - 25, viewport.height - 80, { steps: 8 });
        await page.mouse.up();
        await expect(page.locator('.quick-menu')).toBeHidden();
      }
      await page.locator('.ball').tap();
      await expect(page.locator('.quick-menu')).toBeVisible();
      if (side === 'left') await expect(page.locator('.quick-menu')).toHaveAttribute('data-direction', 'down');
      for (const selector of ['.quick-menu', '.bar']) {
        if (selector === '.bar') await details(page);
        const box = await page.locator(selector).boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
        expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
      }
      await page.locator('.minimize').click();
      await expect(page.locator('.bar')).toBeHidden();
    }
  });
}

test('quick actions use question navigation and native playback without expanding the top player', async ({ page }) => {
  await open(page);
  await page.locator('.ball').tap();
  await page.locator('.quick-toc').click();
  await page.getByRole('button', { name: '朗读第 2 条', exact: true }).click();
  await expect(page.locator('.sheet')).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.id)).toBe('alpha-a2');
  await page.locator('.ball').tap();
  await page.locator('.quick-next').click();
  await expect(page.locator('.quick-menu')).toBeHidden();
  await expect.poll(() => page.locator('[data-chatgpt-search-message-ids="alpha-q2"]').evaluate(el => el.getBoundingClientRect().top)).toBeLessThan(150);
  expect(await page.evaluate(() => window.fixture.active?.id)).toBe('alpha-a2');
  await page.locator('.ball').tap();
  await page.locator('.quick-play').click();
  await expect.poll(() => page.evaluate(() => window.fixture.active.audio.paused)).toBe(true);
  await expect(page.locator('.bar')).toBeHidden();
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a2']);
});

test('masks stay disabled while the input is visible and even without a recognized header', async ({ page }) => {
  await open(page, { after: `
    feed.dataset.railChatTranscript = '';
    feed.style.maskImage = scroller.style.maskImage = 'linear-gradient(transparent, black 90px)';
    const fade = document.createElement('div');
    fade.id = 'audit-fade';
    fade.style.cssText = 'pointer-events:none;position:fixed;inset:0 0 auto;height:80px;background-image:linear-gradient(black,transparent)';
    scroller.after(fade);
  ` });
  const mask = () => page.locator('.feed').evaluate(el => getComputedStyle(el).maskImage);
  await expect.poll(mask).toBe('none');
  await page.locator('.ball').tap();
  await page.locator('.quick-ask').click();
  await expect(page.locator('#prompt-textarea')).toBeVisible();
  await expect(page.locator('#prompt-textarea')).toBeFocused();
  await expect(page.locator('.ball')).toBeVisible();
  await page.locator('#prompt-textarea').fill('retain this draft');
  await page.locator('.ball').tap();
  await page.locator('.quick-ask').click();
  await expect(page.locator('#prompt-textarea')).toBeHidden();
  await page.locator('.ball').tap();
  await page.locator('.quick-ask').click();
  await expect(page.locator('#prompt-textarea')).toHaveValue('retain this draft');
  await expect.poll(mask).toBe('none');
  await expect(page.locator('#audit-fade')).toBeHidden();
  await page.locator('#prompt-textarea').blur();
  await page.locator('main header').evaluate(el => el.remove());
  await expect.poll(mask).toBe('none');
  await expect(page.locator('#audit-fade')).toBeHidden();
  await details(page);
  await page.getByLabel('沉浸阅读', { exact: true }).uncheck();
  await expect.poll(mask).toContain('gradient');
  await expect(page.locator('#audit-fade')).toBeVisible();
});

test('interrupted fullscreen waits for a deliberate ball tap; explicit exit cancels restoration', async ({ page }) => {
  await open(page, { before: fullscreenModel });
  await page.getByRole('button', { name: 'Read aloud', exact: true }).first().click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.paused)).toBe(false);
  await page.locator('.ball').tap();
  await page.locator('.quick-fullscreen').click();
  await expect.poll(() => page.evaluate(() => window.fullscreenAttempts)).toBe(1);
  await page.evaluate(async () => { window.background(true); await document.exitFullscreen(); window.background(false); });
  await expect(page.locator('.quick-menu')).toBeHidden();
  await expect(page.locator('.ball')).toHaveAttribute('aria-label', /恢复全屏/);
  expect(await page.evaluate(() => window.fullscreenAttempts)).toBe(1);
  await page.locator('.ball').tap();
  await expect.poll(() => page.evaluate(() => window.fullscreenAttempts)).toBe(2);
  await expect(page.locator('.quick-menu')).toBeVisible();
  await expect(page.locator('.quick-fullscreen')).toHaveText('退出全屏');
  await page.locator('.quick-fullscreen').click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await page.locator('.ball').tap();
  await page.locator('.ball').tap();
  expect(await page.evaluate(() => window.fullscreenAttempts)).toBe(2);
  await expect(page.locator('.quick-fullscreen')).toHaveText('全屏阅读');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  expect(await page.evaluate(() => window.fixture.active.audio.paused)).toBe(false);
});

test('SPA switches discard an open quick menu and detailed card', async ({ page }) => {
  await open(page);
  await details(page);
  await page.evaluate(() => window.fixture.navigate('beta'));
  await expect(page.locator('.bar')).toBeHidden();
  await expect(page.locator('.quick-menu')).toBeHidden();
  await expect(page.locator('.ball')).toBeVisible();
  await page.locator('.ball').tap();
  await page.evaluate(() => window.fixture.navigate('alpha'));
  await expect(page.locator('.quick-menu')).toBeHidden();
});


test('closing quick controls releases the viewport for a successor waiting beyond the mounted window', async ({ page }) => {
  await open(page, { settings: { continuous: true }, query: 'turns=12&virtual=1&window-size=2&graph=1&seconds=60' });
  await details(page);
  await page.locator('.jump-start').click();
  await expect(page.locator('.feed [data-user-message-bubble]').first()).toContainText('提问 1 ');
  await page.getByRole('button', { name: 'Read aloud', exact: true }).first().click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.id)).toBe('alpha-a1');
  await page.evaluate(() => window.fixture.finish());
  await expect.poll(() => page.evaluate(() => window.fixture.active?.id)).toBe('alpha-a2');
  await page.locator('.ball').tap();
  await page.evaluate(() => window.fixture.finish());
  await expect(page.locator('.title small')).toContainText('下一条');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1', 'alpha-a2']);
  await page.keyboard.press('Escape');
  await expect(page.locator('.quick-menu')).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.fixture.stats.plays), { timeout: 12000 }).toContain('alpha-a3');
  expect(await page.evaluate(() => window.fixture.stats.overlap)).toBe(0);
});
