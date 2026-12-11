// Acceptance cases derived from the v0.6.1 investigation. All traffic stays on the local fixture.
import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const file = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
const [reader, fixture] = await Promise.all([file('dist/chatgpt-mobile-reader.user.js'), file('fixtures/chat.html')]);

async function open(page, { afterThread = '', settings = {}, query = 'turns=6&local-index=1', staged = false } = {}) {
  const html = fixture.replace('<main>', (staged ? '<div id="stage">' : '') + '<main>')
    .replace('</main>', '</main>' + (staged ? '</div>' : ''))
    .replace('  thread(conversation);', () => '  thread(conversation);\n' + afterThread);
  await page.route('**/c/alpha*', route => route.fulfill({ contentType: 'text/html', body: html }));
  const initial = JSON.stringify({ immersive: false, rate: 1.5, ...settings });
  await page.addInitScript({ content: 'localStorage.setItem("chatgpt-mobile-reader:v1:settings",' + JSON.stringify(initial) + ');\n' + reader });
  await page.goto('/c/alpha?' + query);
  await expect(page.locator('.toc-button')).toBeVisible();
}

const titles = page => page.locator('.sheet .row-title');
const read = (page, n) => page.getByRole('button', { name: 'Read aloud', exact: true }).nth(n);
const rate = page => page.evaluate(() => window.fixture.active?.audio.playbackRate);
const plays = page => page.evaluate(() => window.fixture.stats.plays);

test('slow mount and replacement of the observed ancestor both populate the directory', async ({ page }) => {
  await open(page, { staged: true, afterThread: 'window.auditTurns = [...feed.children]; feed.replaceChildren();' });
  await page.locator('.toc-button').click();
  await expect(page.locator('.sheet .empty')).toBeVisible();
  await page.evaluate(() => document.querySelector('.feed').append(window.auditTurns[0]));
  await expect(titles(page)).toHaveCount(1);
  await page.waitForTimeout(350); // let work from opening the sheet and the first append settle
  await page.evaluate(() => {
    const stage = document.querySelector('#stage');
    const next = stage.cloneNode(true);
    next.querySelector('.feed').append(...window.auditTurns.slice(1));
    stage.replaceWith(next);
  });
  await expect(page.locator('#stage article')).toHaveCount(6);
  await expect(titles(page)).toHaveCount(6);
});

test('disjoint windows retain both segments and a bridging window joins them', async ({ page }) => {
  await open(page, { afterThread: 'window.auditTurns = [...feed.children]; feed.replaceChildren(...window.auditTurns.slice(0, 2));' });
  await page.locator('.toc-button').click();
  await expect(titles(page)).toHaveCount(2);
  await expect(titles(page).first()).toContainText('提问 1');
  await page.evaluate(() => document.querySelector('.feed').replaceChildren(...window.auditTurns.slice(4)));
  await expect(titles(page)).toHaveCount(4);
  await expect(titles(page).first()).toContainText('提问 1');
  await expect(titles(page).last()).toContainText('提问 6');
  await page.evaluate(() => document.querySelector('.feed').replaceChildren(...window.auditTurns.slice(1, 5)));
  await expect(titles(page)).toHaveCount(6);
});

test('late old shells without ownership stay out of the new conversation', async ({ page }) => {
  await open(page, { afterThread: `
    delete scroller.dataset.conversationId;
    for (const el of feed.querySelectorAll('[data-chatgpt-selection-conversation-id]')) delete el.dataset.chatgptSelectionConversationId;
    const lateOld = feed.children[1];
    const firstNew = renderTurn('beta', 0, 0);
    window.showTransition = () => { history.pushState({}, '', '/c/beta'); feed.replaceChildren(lateOld, firstNew); };
    feed.replaceChildren(feed.children[0]);
  ` });
  await expect(page.locator('.compact .title')).toContainText('alpha 提问 1');
  await page.evaluate(() => window.showTransition());
  await expect(page).toHaveURL(/\/c\/beta$/);
  await page.locator('.toc-button').click();
  await expect(titles(page)).toHaveCount(1);
  await expect(titles(page).last()).toContainText('beta 提问 1');
});

test('owned native playback retains the configured rate after a site reset', async ({ page }) => {
  await open(page);
  await read(page, 0).click();
  await expect.poll(() => plays(page)).toContain('alpha-a1');
  await expect.poll(() => rate(page)).toBe(1.5);
  await page.evaluate(() => { window.fixture.active.audio.playbackRate = 1; });
  await page.waitForTimeout(500);
  expect(await rate(page)).toBe(1.5);
});

test('native playback recognizes the requested ID second in a search unit', async ({ page }) => {
  await open(page, { afterThread: "feed.querySelector('[data-markdown-text-style]').dataset.chatgptSearchMessageIds = 'aux alpha-a1';" });
  await read(page, 0).click();
  await expect.poll(() => plays(page)).toContain('alpha-a1');
  await page.waitForTimeout(350);
  expect(await rate(page)).toBe(1.5);
});

test('natural EOF at a partial DOM tail waits for and plays a late successor with follow off', async ({ page }) => {
  await open(page, { query: 'turns=2&local-index=1&seconds=3', settings: { continuous: true, follow: 'off' },
    afterThread: 'window.auditNext = feed.lastElementChild; window.auditNext.remove();' });
  await read(page, 0).click();
  await expect.poll(() => plays(page)).toContain('alpha-a1');
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.ended), { timeout: 8500 }).toBe(true);
  await expect(page.locator('.title small')).toContainText('缺少相邻回答');
  await page.evaluate(() => document.querySelector('.feed').append(window.auditNext));
  await page.locator('.toc-button').click();
  await expect(titles(page)).toHaveCount(2);
  await expect.poll(() => plays(page)).toEqual(['alpha-a1', 'alpha-a2']);
});

test('a late graph from the first visit cannot overwrite the second visit to A', async ({ page }) => {
  let releaseOld, started, count = 0;
  const gate = new Promise(resolve => { releaseOld = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  await page.route('**/backend-api/conversation/alpha*', async route => {
    const old = ++count === 1;
    const url = new URL(route.request().url());
    url.searchParams.set('turns', old ? '2' : '1');
    const response = await route.fetch({ url: url.href });
    if (old) { started(); await gate; }
    await route.fulfill({ response });
  });
  try {
    await open(page, { query: 'turns=1' });
    await page.evaluate(() => { void window.fixture.graph(); });
    await requested;
    await page.evaluate(() => {
      history.pushState({}, '', '/c/beta');
      history.pushState({}, '', '/c/alpha');
    });
    await page.evaluate(() => window.fixture.graph());
    await page.locator('.toc-button').click();
    await expect(titles(page)).toHaveCount(1);
    await expect(page.locator('.sheet .scan')).toBeHidden();
    releaseOld();
    await page.waitForTimeout(500);
    await expect(titles(page)).toHaveCount(1);
    await expect(page.locator('.sheet .scan')).toBeHidden();
  } finally { releaseOld(); }
});

test('the Start control retains the previously indexed tail in a separate segment', async ({ page }) => {
  await open(page, { query: 'turns=40&virtual=1&local-index=1&window-size=5' });
  await page.locator('.toc-button').click();
  const rows = page.locator('.sheet .row');
  await expect(rows.first()).toBeVisible();
  const oldTail = await rows.last().getAttribute('data-id');
  expect(Number(oldTail.match(/alpha-a(\d+)/)?.[1])).toBeGreaterThan(30);
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(page.locator('.sheet')).toBeHidden();
  if (await page.locator('.reading-navigation').isHidden()) await page.locator('.navigation-toggle').click();
  await page.getByRole('button', { name: '开头', exact: true }).click();
  await expect(page.locator('.feed [data-user-message-bubble]').first()).toContainText('提问 1 ');
  await page.locator('.toc-button').click();
  await expect(titles(page).filter({ hasText: '提问 1 ' })).toHaveCount(1);
  await expect(page.locator('.sheet .row[data-id="' + oldTail + '"]')).toHaveCount(1);
});

for (const history of ['graph=1', 'local-index=1']) {
  test('foreground read-ahead loads the next window with follow off (' + history + ')', async ({ page }) => {
    await open(page, { query: 'turns=20&virtual=1&window-size=2&seconds=2&' + history,
      settings: { continuous: true, follow: 'off' } });
    await page.locator('.navigation-toggle').click();
    await page.getByRole('button', { name: '开头', exact: true }).click();
    await expect(page.locator('.feed [data-user-message-bubble]').first()).toContainText('提问 1 ');
    await page.locator('.toc-button').click();
    const first = page.locator('.sheet .row[data-id="alpha-a1"]');
    await first.locator('.row-play').click();
    await expect.poll(() => plays(page), { timeout: 12000 }).toContain('alpha-a3');
    expect((await page.evaluate(() => window.fixture.stats.requests)).slice(0, 3)).toEqual(['alpha-a1', 'alpha-a2', 'alpha-a3']);
    expect(await page.evaluate(() => window.fixture.stats.overlap)).toBe(0);
    expect(await page.evaluate(() => window.fixture.scroller.scrollTop)).toBeGreaterThan(0);
  });
}

test('turning continuous off while waiting prevents late content from starting', async ({ page }) => {
  await open(page, { query: 'turns=2&seconds=2', settings: { continuous: true, follow: 'off' },
    afterThread: 'window.auditNext = feed.lastElementChild; window.auditNext.remove();' });
  await read(page, 0).click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.ended)).toBe(true);
  await page.locator('.compact .title').click();
  await page.locator('.mode').click();
  await page.evaluate(() => document.querySelector('.feed').append(window.auditNext));
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
});

test('a newer graph wins when an older request finishes later within the same visit', async ({ page }) => {
  let releaseOld, started;
  let count = 0;
  const gate = new Promise(resolve => { releaseOld = resolve; });
  const requested = new Promise(resolve => { started = resolve; });
  await page.route('**/backend-api/conversation/alpha*', async route => {
    const old = ++count === 1;
    const url = new URL(route.request().url());
    url.searchParams.set('turns', old ? '2' : '1');
    const response = await route.fetch({ url: url.href });
    if (old) { started(); await gate; }
    await route.fulfill({ response });
  });
  try {
    await open(page, { query: 'turns=1' });
    await page.evaluate(() => { void window.fixture.graph(); });
    await requested;
    await page.evaluate(() => window.fixture.graph());
    await page.locator('.toc-button').click();
    await expect(titles(page)).toHaveCount(1);
    await expect(page.locator('.sheet .scan')).toBeHidden();
    releaseOld();
    await page.waitForTimeout(500);
    await expect(titles(page)).toHaveCount(1);
  } finally { releaseOld(); }
});

test('a late native button wakes the waiting successor without replacing the finished ticket early', async ({ page }) => {
  await open(page, { query: 'turns=2&seconds=2', settings: { continuous: true, follow: 'off' },
    afterThread: "window.auditButton = feed.lastElementChild.querySelector('button'); window.auditButton.remove();" });
  await read(page, 0).click();
  await expect.poll(() => page.evaluate(() => window.fixture.active?.audio.ended)).toBe(true);
  await expect(page.locator('.title small')).toContainText('点按定位');
  expect(await page.evaluate(() => window.fixture.stats.requests)).toEqual(['alpha-a1']);
  await page.evaluate(() => document.querySelector('.feed').lastElementChild.append(window.auditButton));
  await expect.poll(() => plays(page)).toEqual(['alpha-a1', 'alpha-a2']);
});
