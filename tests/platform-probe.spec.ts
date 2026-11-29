import { expect, test } from '@playwright/test';

test('native click, replicated speech bytes and ended can advance an independent track', async ({ page }) => {
  await page.goto('/');
  const runs = await page.evaluate(async () => {
    const results: string[] = [];
    const button = document.createElement('button');
    document.body.append(button);
    let id = 0;
    return new Promise<string[]>((resolve, reject) => {
      button.onclick = async () => {
        try {
          const message = ++id;
          const response = await fetch('/backend-api/synthesize?seconds=0.3');
          const retained = response.clone().arrayBuffer();
          const url = URL.createObjectURL(await response.blob());
          const audio = new Audio(url);
          audio.addEventListener('ended', async () => {
            try {
              results.push(`${message}:${(await retained).byteLength}:${audio.ended}`);
              URL.revokeObjectURL(url);
              if (message === 1) button.click();
              else resolve(results);
            } catch (error) { reject(error); }
          }, { once: true });
          await audio.play();
        } catch (error) { reject(error); }
      };
      button.click();
    });
  });
  expect(runs).toEqual(['1:4844:true', '2:4844:true']);
});

test('reverse thread scrolling has a negative older boundary', async ({ page }) => {
  await page.goto('/');
  const offsets = await page.evaluate(() => {
    const scroller = document.createElement('div');
    scroller.style.cssText = 'height:200px;overflow:auto;display:flex;flex-direction:column-reverse';
    for (let i = 0; i < 15; i++) {
      const child = document.createElement('div');
      child.style.cssText = 'flex:0 0 60px';
      child.textContent = String(i);
      scroller.append(child);
    }
    document.body.append(scroller);
    const newer = scroller.scrollTop;
    scroller.scrollTop = -10000;
    return [newer, scroller.scrollTop, scroller.scrollHeight - scroller.clientHeight];
  });
  expect(offsets).toEqual([0, -700, 700]);
});
