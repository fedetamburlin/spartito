import { expect, test } from '@playwright/test';
import { openShared, previewPage } from './helpers';

// Bar markers are structure, not lyrics: they must render as rules on the
// chord row and never appear as text in the printed sheet.

const SONG = `{title: Bars}
{start_of_verse}
[F]At[|] [Dm7]last[|]
{end_of_verse}`;

test.describe('bar lines', () => {
  test('draws real rules and keeps them out of the lyrics', async ({ page }) => {
    await openShared(page, SONG);

    const bars = previewPage(page).locator('.line .bar');
    await expect(bars).toHaveCount(2);
    await expect(previewPage(page)).not.toContainText('[|]');
    await expect(previewPage(page)).toContainText('At');
    await expect(previewPage(page)).toContainText('last');

    const box = await bars.first().boundingBox();
    expect(box?.height ?? 0).toBeGreaterThan(8);
  });
});
