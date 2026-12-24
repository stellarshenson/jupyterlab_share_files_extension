import { expect } from '@jupyterlab/galata';

/**
 * Dragging a file-browser row onto a panel drop target.
 *
 * The file browser drags with Lumino, which reads real mouse events: a
 * mousedown on the row, a move past the 5px threshold that starts the drag,
 * then moves that carry `lm-dragenter` / `lm-dragover` to whatever sits under
 * the cursor, and a mouseup that fires `lm-drop` there. Playwright's
 * `dragAndDrop` helper sends the HTML5 drag events instead, which Lumino
 * ignores, so this drives the mouse directly.
 *
 * The release waits for the target's own highlight class: Lumino sets its
 * current drop target from the `lm-dragenter` it dispatches under the
 * cursor, and under parallel load that can land several frames after the
 * move. Releasing on a timer instead dropped on nothing about one run in
 * three.
 */
export async function dragOnto(
  page: any,
  name: string,
  target: any,
  others: string[] = []
): Promise<void> {
  await dragOver(page, name, target, others);
  await page.mouse.up();
}

/**
 * `dragOnto` without the release: the drag is held over `target` until the
 * caller releases the mouse. `marked` is the element that takes the
 * highlight, the target itself unless the target passes the drag on to an
 * element around it.
 */
export async function dragOver(
  page: any,
  name: string,
  target: any,
  others: string[] = [],
  marked: any = target
): Promise<void> {
  await page.filebrowser.openHomeDirectory();
  await page.filebrowser.revealFileInBrowser(name);
  // a path opens its folder, whose list shows the last part
  const listed = name.split('/').pop();
  const source = page
    .getByRole('region', { name: 'File Browser Section' })
    .getByRole('listitem', { name: new RegExp(`^Name: ${listed}`) });
  await source.click();
  // a multi-selection: the drag of one selected row carries them all
  for (const other of others) {
    await page
      .getByRole('region', { name: 'File Browser Section' })
      .getByRole('listitem', { name: new RegExp(`^Name: ${other}`) })
      .click({ modifiers: ['ControlOrMeta'] });
  }
  const from = await boxOf(source, `the file browser row ${name}`);
  const to = await boxOf(target, `the drop target of ${name}`);
  const toX = to.x + to.width / 2;
  const toY = to.y + Math.min(to.height / 2, 12);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  // past Lumino's 5px drag threshold first, then onto the target
  await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2);
  await page.mouse.move(toX, toY, { steps: 12 });
  // nudge until the marked element takes the highlight, so the release lands on the target
  for (let i = 0; i < 20; i++) {
    const lit = await marked.evaluate((el: HTMLElement) =>
      el.classList.contains('jp-mod-dropTarget')
    );
    if (lit) {
      break;
    }
    await page.mouse.move(toX, toY + (i % 2 === 0 ? 1 : -1));
  }
  await expect(marked).toHaveClass(/jp-mod-dropTarget/);
}

/**
 * The box of `locator`, found again when a redraw replaced the element
 * between finding and measuring it: the panel rebuilds every row on each
 * read of its lists, once a second while a hub copies.
 */
async function boxOf(locator: any, what: string): Promise<any> {
  let box: any = null;
  await expect
    .poll(async () => (box = await locator.boundingBox()), {
      message: `no bounding box for ${what}`
    })
    .not.toBeNull();
  return box;
}
