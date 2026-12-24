import { expect, test } from '@jupyterlab/galata';

/**
 * The strip that names a lost connection to the Jupyter server
 * (ACC-PANEL-246 to ACC-PANEL-256, DEF-PANEL-150-PAGE-WIPE). The share is a
 * real one; only the three list requests are failed, answered in the
 * server's place, or let through.
 */

const API = '/jupyterlab-share-files-extension/api';
const PANEL = '#jupyterlab-share-files-extension-panel';
const LOST = 'No connection to the server - retrying.';
const HTML = '<!DOCTYPE html><html><body>Sign in</body></html>';

test('ACC-PANEL-246 to ACC-PANEL-256 - the strip names a lost connection, the rows stay, and Refresh clears it', async ({
  page
}) => {
  await page.evaluate(async (api: string) => {
    await fetch(`${api}/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Kept Share', paths: [] })
    });
  }, API);
  await page.sidebar.openTab('jupyterlab-share-files-extension-panel');
  const panel = page.locator(PANEL);
  const refresh = panel.locator('button[title="Refresh"]');
  const strip = panel.locator('.jp-ShareFilesPanel-error');
  const row = panel
    .locator('.jp-ShareFilesPanel-item', { hasText: 'Kept Share' })
    .first();
  await refresh.click();
  await expect(row).toBeVisible({ timeout: 30000 });

  const reaches = (route: any) => route.continue();
  const fails = (route: any) => route.abort();
  const page_ = (status: number) => (route: any) =>
    route.fulfill({ status, contentType: 'text/html', body: HTML });
  const json = (status: number, body: unknown) => (route: any) =>
    route.fulfill({ status, json: body });
  const steps: Array<[string, (route: any) => Promise<void>, string]> = [
    ['LOST-FAIL: the request fails', fails, LOST],
    ['LOST-CLICK: it fails again', fails, LOST],
    ['LOST-CLICK: the server answers', reaches, ''],
    ['LOST-PAGE: a page answers 200', page_(200), LOST],
    ['LOST-REFUSED: a refusal', json(502, { error: 'no such hub' }), ''],
    ['LOST-GATE: a page answers 530', page_(530), LOST],
    ['LOST-CLICK: the server answers again', reaches, ''],
    [
      'LOST-HUB: JupyterHub answers 424',
      json(424, { status: 424, message: 'server not running' }),
      LOST
    ],
    ['LOST-CLICK: the server answers at the end', reaches, '']
  ];

  let sent = 0;
  let act = reaches;
  await page.route(
    new RegExp(`${API}/(shares|requests|connections)(\\?.*)?$`),
    async (route: any) => {
      sent += 1;
      await act(route);
    }
  );

  for (const [step, action, text] of steps) {
    act = action;
    const before = sent;
    await refresh.click();
    await expect
      .poll(() => sent, `${step}: a click asks the server`)
      .toBeGreaterThan(before);
    // the button stops turning once the read has settled
    await expect(refresh, step).not.toHaveClass(/jp-mod-spinning/, {
      timeout: 30000
    });
    await expect(strip, step).toHaveText(text);
    await expect(strip, step).toBeVisible({ visible: text !== '' });
    await expect(row, step).toBeVisible();
    if (text) {
      const box = async (selector: string) =>
        (await panel.locator(selector).first().boundingBox())!;
      const header = await box('.jp-ShareFilesPanel-header');
      const own = await box('.jp-ShareFilesPanel-error');
      const list = await box('.jp-ShareFilesPanel-section');
      expect(own.y, step).toBeGreaterThanOrEqual(header.y + header.height);
      expect(list.y, step).toBeGreaterThanOrEqual(own.y + own.height);
    }
  }
});
