import { expect, test } from '@playwright/test';

const models = Array.from({ length: 28 }, (_, i) => 'go-model-' + (i + 1));
for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 640 }]) {
  test.describe('model menu at ' + viewport.width, () => {
    test.use({ viewport, hasTouch: viewport.width < 640 });
    test('scrolls inside the menu to the last model and selects it', async ({ page }) => {
      const notebook = { id: 'scroll-check', title: 'Проверка', defaultProvider: 'opencode-go',
        defaultModel: models[0], createdAt: new Date().toISOString() };
      await page.route('**/api/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        const json = path === '/api/providers'
          ? { providers: [{ id: 'opencode-go', defaultModel: models[0], models }] }
          : path === '/api/notebooks/' + notebook.id ? notebook
          : { sources: [], messages: [], artifacts: [], groups: [] };
        await route.fulfill({ json });
      });
      await page.goto('/notebooks/' + notebook.id);
      if (viewport.width < 640) await page.getByText('Чат', { exact: true }).first().click();
      const model = page.getByTestId('chat-model');
      await model.getByRole('button', { name: models[0], exact: true }).click();
      const last = model.getByRole('button', { name: models[models.length - 1], exact: true });
      const menu = last.locator('..');
      await expect(last).toBeAttached();
      const geometry = await menu.evaluate((el) => ({
        top: el.getBoundingClientRect().top,
        visibleHeight: el.clientHeight, naturalHeight: el.scrollHeight,
        overflowY: getComputedStyle(el).overflowY,
      }));
      expect(geometry.top).toBeGreaterThanOrEqual(0);
      expect(geometry.visibleHeight).toBeLessThan(geometry.naturalHeight);
      expect(geometry.overflowY).toBe('auto');
      await menu.hover();
      await page.mouse.wheel(0, geometry.naturalHeight);
      await expect.poll(() => menu.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await last.click();
      await expect(model.getByRole('button')).toHaveText(models[models.length - 1]);
    });
  });
}
