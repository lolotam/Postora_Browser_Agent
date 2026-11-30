// The Connectors page of the Settings, with a fake MCP server on the computer.
//
// The panel never talks to the server: the worker does. The page adds the
// connector, switches it on, reviews the list of the tools and approves it,
// and the pin lands in the store of the worker.
import assert from 'node:assert/strict';
import { startFakeMcpServer } from '../helpers/fake-mcp-server.js';

export async function runConnectorsScenario(context, extensionId) {
  const panel = await context.newPage();
  const errors = [];
  panel.on('pageerror', (error) => errors.push(error.message));
  const server = await startFakeMcpServer();
  try {
    await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/index.html`);
    await panel.waitForFunction(() => document.getElementById('settingsRowConnectors'));
    // A fresh profile opens the settings on its own; the index is where the
    // sections are.
    if (await panel.isVisible('#settingsView')) {
      for (let n = 0; n < 4 && await panel.isHidden('#settingsIndex'); n += 1) await panel.click('#closeSettingsBtn');
    } else {
      await panel.click('#overflowBtn');
      await panel.click('#settingsBtn');
    }
    await panel.waitForSelector('#settingsIndex:not([hidden])');
    await panel.click('#settingsRowConnectors');
    await panel.waitForSelector('#page-connectors:not([hidden])');
    assert.equal(await panel.isVisible('#connectorsEmpty'), true, 'the list starts empty');

    // The name of a connector is the user's own, and it is unique.
    await panel.click('#connectorsAdd');
    await panel.waitForSelector('#connectorDialog[open]');
    await panel.fill('#connectorNameInput', 'Fake');
    await panel.fill('#connectorAddressInput', server.url);
    // The address is plain http on the computer itself: the page asks about
    // it before it is used.
    await panel.waitForSelector('#connectorConfirmField:not([hidden])');
    assert.match(await panel.textContent('#connectorConfirmNote'), /127\.0\.0\.1/);
    await panel.check('#connectorConfirm');
    await panel.click('#connectorDialogSave');
    await panel.waitForSelector('#connectorDialog', { state: 'hidden' });
    await panel.waitForSelector('#connectorsList .connector-row');
    assert.match(await panel.textContent('#connectorsList'), /Fake/);
    assert.equal(await panel.isVisible('#connectorsEmpty'), false, 'the list is not empty any more');

    // The same name, with another case, is refused.
    await panel.click('#connectorsAdd');
    await panel.waitForSelector('#connectorDialog[open]');
    await panel.fill('#connectorNameInput', 'fake');
    await panel.fill('#connectorAddressInput', server.url);
    await panel.check('#connectorConfirm');
    await panel.click('#connectorDialogSave');
    await panel.waitForSelector('#connectorDialogError:not([hidden])');
    assert.match(await panel.textContent('#connectorDialogError'), /Another connector has this name/);
    await panel.click('#connectorDialogCancel');
    await panel.waitForSelector('#connectorDialog', { state: 'hidden' });

    // The switch of the connector is saved at once, and the worker connects
    // and asks the server for its tools.
    await panel.click('#connectorsList .connector-row input[role="switch"]');
    await panel.waitForFunction(() => (document.querySelector('#connectorsList .connector-row small')?.textContent ?? '').includes('review'));

    // The page of the connector shows the tools of the server.
    await panel.click('#connectorsList .connector-row-open');
    await panel.waitForSelector('#page-connector:not([hidden])');
    await panel.waitForSelector('#connectorTools .connector-tool');
    const tools = await panel.textContent('#connectorTools');
    assert.match(tools, /echo/);
    assert.match(tools, /Says back what it is given/);

    // The review says that the text of the tools is the text of the server.
    await panel.click('#connectorReview');
    await panel.waitForSelector('#connectorReviewDialog[open]');
    const review = await panel.textContent('#connectorReviewDialog');
    assert.match(review, /names and the descriptions of the tools are text from the server/);
    assert.match(review, /echo/);
    await panel.click('#connectorReviewApprove');
    await panel.waitForSelector('#connectorReviewDialog', { state: 'hidden' });

    // The list is approved: the pin is in the store of the worker.
    const stored = await panel.evaluate(async () => (await chrome.storage.local.get('connectors')).connectors);
    assert.ok(stored.items[0].pinned.fingerprint, 'the list of the tools is pinned');
    assert.equal(stored.items[0].enabled, true, 'the connector is on');

    // The key of a connector is never in the page.
    const shown = await panel.evaluate(() => document.getElementById('page-connector').innerHTML);
    assert.equal(/secret|password|token/i.test(shown.replace(/sign-?in|token field/gi, '')), false, 'no key is in the page');

    // The page in Arabic fits its column.
    await panel.evaluate(async () => {
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: { ...settings, uiLanguage: 'ar' } });
    });
    await panel.reload();
    await panel.waitForFunction(() => document.getElementById('settingsRowConnectors'));
    if (await panel.isVisible('#settingsView')) {
      for (let n = 0; n < 4 && await panel.isHidden('#settingsIndex'); n += 1) await panel.click('#closeSettingsBtn');
    } else {
      await panel.click('#overflowBtn');
      await panel.click('#settingsBtn');
    }
    await panel.waitForSelector('#settingsIndex:not([hidden])');
    await panel.click('#settingsRowConnectors');
    await panel.waitForSelector('#page-connectors:not([hidden])');
    await panel.waitForFunction(() => document.querySelector('#connectorsList .connector-row strong')?.textContent);
    assert.equal(await panel.evaluate(() => document.documentElement.dir), 'rtl');
    const box = await panel.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    assert.ok(box.sw <= box.cw + 1, `the Arabic page overflows its column (${box.sw} > ${box.cw})`);

    // The connector is removed after the confirmation.
    await panel.click('#connectorsList .connector-row-open');
    await panel.waitForSelector('#page-connector:not([hidden])');
    await panel.click('#connectorRemove');
    await panel.waitForSelector('#connectorRemoveDialog[open]');
    await panel.click('#connectorRemoveConfirm');
    await panel.waitForSelector('#connectorRemoveDialog', { state: 'hidden' });
    await panel.waitForFunction(() => !document.querySelector('#connectorsList .connector-row'));
    assert.equal((await panel.evaluate(async () => (await chrome.storage.local.get('connectors')).connectors)).items.length, 0);

    assert.deepEqual(errors, []);
    console.log('\n== scenario: connectors ==\nadded, named, switched on, reviewed, pinned and removed; the Arabic page fits its column');
    return [];
  } catch (error) {
    return [`Connectors: ${error.stack ?? error.message}`];
  } finally {
    await panel.evaluate(async () => {
      await chrome.storage.local.remove('connectors');
    }).catch(() => {});
    await panel.close();
    await server.close();
  }
}
