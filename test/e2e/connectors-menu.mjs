// The Connectors list of the `+` menu of the composer.
//
// The menu attaches a connector to the chat as a hint, the chips above the text
// box show what is attached, and the `@` of the composer offers the name of
// the connector that is on. The switch of the menu and the switch of the
// Settings page are one state: the worker tells every panel about a change.
import assert from 'node:assert/strict';

/** Leaves the settings and comes back to the chat, whatever page is open. */
async function backToChat(panel) {
  for (let n = 0; n < 4 && await panel.isVisible('#settingsView'); n += 1) {
    await panel.click('#closeSettingsBtn');
    await panel.waitForTimeout(100);
  }
  await panel.waitForSelector('#chatView:not([hidden])');
}

export async function runConnectorsMenuScenario(context, extensionId) {
  const panel = await context.newPage();
  const errors = [];
  panel.on('pageerror', (error) => errors.push(error.message));
  try {
    await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/index.html`);
    // A connector the user configured: the store of the worker holds it. It is
    // on, so the agent may call it and the `@` offers its name. The interface
    // is in English, so the words of the menu are the ones of the test.
    await panel.evaluate(async () => {
      const { mergeSettings } = await import(chrome.runtime.getURL('src/lib/settings.js'));
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({
        settings: mergeSettings({ ...(settings ?? {}), uiLanguage: 'en' }),
        connectors: {
          revision: 1,
          version: 1,
          items: [{
            id: 'c_fake',
            name: 'Fake',
            kind: 'remote',
            enabled: true,
            remote: { url: 'https://fake.test/mcp' },
            auth: { type: 'none', token: '', headers: {}, env: {} },
            pinned: {},
            toolPrefs: {},
            slug: 'fake_fake',
            createdAt: 0,
          }],
        },
      });
    });
    await panel.reload();
    await panel.waitForFunction(() => document.getElementById('modelQuickLabel')?.textContent);
    // The settings open on their own while no model is saved. The composer is
    // on the chat, and that is where the menu lives.
    await backToChat(panel);

    // The `+` menu opens with the Connectors row, and the row opens the list.
    await panel.click('#attachBtn');
    await panel.waitForSelector('#composerPlusMenu:not([hidden])');
    assert.match(await panel.textContent('#composerPlusMain'), /Connectors/);
    await panel.click('#connectorsMenuBtn');
    await panel.waitForSelector('#connectorsMenu:not([hidden])');
    await panel.waitForSelector('#connectorsMenuList .connector-menu-row');
    assert.match(await panel.textContent('#connectorsMenuList'), /Fake/);

    // The checkbox attaches the connector to this chat, and the chip shows it.
    await panel.click('#connectorsMenuList .connector-menu-attach');
    await panel.waitForSelector('#connectorChips:not([hidden])');
    assert.match(await panel.textContent('#connectorChips'), /Fake/);
    assert.equal(await panel.getAttribute('#connectorsMenuList .connector-menu-attach', 'aria-checked'), 'true');

    // The `@` of the composer offers the name of the connector that is on, and
    // choosing it writes the name into the draft.
    await panel.click('#input');
    await panel.fill('#input', '@');
    await panel.waitForSelector('#composerSuggest:not([hidden])');
    assert.match(await panel.textContent('#composerSuggest'), /Fake/);
    await panel.click('#composerSuggest .suggest-item');
    assert.equal(await panel.inputValue('#input'), '@Fake ');

    // The chip removes the connector from this chat.
    await panel.click('#connectorChips button');
    await panel.waitForSelector('#connectorChips', { state: 'hidden' });
    assert.equal(await panel.getAttribute('#connectorsMenuList .connector-menu-attach', 'aria-checked'), 'false');

    // Escape closes the menu and the focus goes back to the `+` button.
    await panel.click('#attachBtn');
    await panel.waitForSelector('#composerPlusMenu:not([hidden])');
    await panel.keyboard.press('Escape');
    await panel.waitForSelector('#composerPlusMenu', { state: 'hidden' });
    assert.equal(await panel.evaluate(() => document.activeElement.id), 'attachBtn');

    // The switch of the Settings page is the switch of the menu: the worker
    // tells every panel, and the menu draws the new state.
    await panel.click('#overflowBtn');
    await panel.click('#settingsBtn');
    await panel.waitForSelector('#settingsIndex:not([hidden])');
    await panel.click('#settingsRowConnectors');
    await panel.waitForSelector('#page-connectors:not([hidden])');
    await panel.waitForSelector('#connectorsList .connector-row');
    await panel.click('#connectorsList .connector-row input[role="switch"]');
    await panel.waitForFunction(() => !document.querySelector('#connectorsList .connector-row') && (document.querySelector('#connectorsUnconnectedList .connector-row[data-connector] small')?.textContent ?? '').includes('Off'));
    await backToChat(panel);
    await panel.click('#attachBtn');
    await panel.click('#connectorsMenuBtn');
    await panel.waitForSelector('#connectorsMenuList .connector-menu-row');
    await panel.waitForFunction(() => (document.querySelector('#connectorsMenuList .connector-menu-row small')?.textContent ?? '').includes('Off'));
    assert.match(await panel.textContent('#connectorsMenuList'), /Off/);

    // The list in Arabic follows the direction of the interface and fits the
    // column of the panel.
    await panel.evaluate(async () => {
      const { mergeSettings } = await import(chrome.runtime.getURL('src/lib/settings.js'));
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: mergeSettings({ ...(settings ?? {}), uiLanguage: 'ar' }) });
    });
    await panel.reload();
    await panel.waitForFunction(() => document.getElementById('modelQuickLabel')?.textContent);
    await backToChat(panel);
    await panel.click('#attachBtn');
    await panel.click('#connectorsMenuBtn');
    await panel.waitForSelector('#connectorsMenuList .connector-menu-row');
    assert.equal(await panel.evaluate(() => document.documentElement.dir), 'rtl');
    const box = await panel.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    assert.ok(box.sw <= box.cw + 1, `the Arabic menu overflows its column (${box.sw} > ${box.cw})`);

    assert.deepEqual(errors, []);
    console.log('\n== scenario: connectors-menu ==\nthe list of the `+` menu, the chip, the `@`, the Escape and the state of the Settings page all agree');
    return [];
  } catch (error) {
    return [`Connectors menu: ${error.stack ?? error.message}`];
  } finally {
    await panel.evaluate(async () => {
      const { mergeSettings } = await import(chrome.runtime.getURL('src/lib/settings.js'));
      const { settings } = await chrome.storage.local.get('settings');
      await chrome.storage.local.set({ settings: mergeSettings({ ...(settings ?? {}), uiLanguage: 'en' }) });
      await chrome.storage.local.remove('connectors');
    }).catch(() => {});
    await panel.close();
  }
}
