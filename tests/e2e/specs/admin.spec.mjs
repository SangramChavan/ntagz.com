import { test, expect } from '@playwright/test';
import { adminSignIn, uniq } from './helpers.mjs';

test('admin: Home is the first screen; a campaign can be created, saved and reopened from its address', async ({ page }) => {
  await adminSignIn(page);
  await expect(page.getByRole('heading', { name: 'What needs doing' })).toBeVisible();
  await page.goto(page.url().split('#')[0] + '#/customers/campaigns');
  await page.getByRole('button', { name: 'New campaign' }).click();
  const name = uniq('Campaign ');
  await page.locator('.field input').first().fill(name);
  await page.getByLabel('Subject', { exact: false }).first().fill('Hello');
  await page.getByRole('button', { name: /^Save/ }).first().click();
  await expect(page).toHaveURL(/campaigns\?id=(?!new)/);
  await page.reload();
  await expect(page.locator('.field input').first()).toHaveValue(name);
});
