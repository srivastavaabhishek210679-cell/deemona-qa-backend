const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: false
  });
  const context = await browser.newContext({
    storageState: 'qa-data\\recording\\session.json'
  });
  const page = await context.newPage();
  await page.goto('https://finance.deemona.com/memory');
  await page.getByRole('link', { name: 'Accounting' }).click();
  await page.getByRole('button', { name: 'Accounts Receivable' }).click();
  await page.getByRole('button', { name: '+ New sales invoice' }).click();
  await page.getByRole('textbox', { name: 'New customer name' }).click();
  await page.getByRole('textbox', { name: 'New customer name' }).fill('brendon tech');
  await page.getByRole('textbox', { name: 'e.g. Software development' }).click();
  await page.getByRole('textbox', { name: 'e.g. Software development' }).fill('deals in hardware');
  await page.getByRole('spinbutton').first().click();
  await page.getByRole('spinbutton').first().fill('1000000');
  await page.getByRole('button', { name: 'Create invoice' }).click();
  await page.getByRole('button', { name: 'Record receipt' }).click();
  await page.getByRole('button', { name: 'Save' }).click();

  // ---------------------
  await context.close();
  await browser.close();
})();
