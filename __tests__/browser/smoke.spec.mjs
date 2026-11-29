import { test, expect } from '@playwright/test';
import { openReport } from './support.mjs';

test('production ReportClient renders the fixture report', async ({ page }) => {
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  const { unhandled } = await openReport(page);
  await expect(page.getByText('Action Plan').first()).toBeVisible();
  await expect(page.getByText('LCP breakdown').first()).toBeVisible();
  expect(errors).toEqual([]);
  expect(unhandled).toEqual([]);
});
