// Optional installed-host integration check for a local connector.
//
// The private native host has to be installed (`node native/install.mjs`), and
// the extension is loaded unpacked. The check starts a local connector the
// way the user does it, from the panel, behind the card of the user, and
// then watches the program of the connector: an open native port has to keep
// the service worker of the extension alive, or the program goes with it.
//
//   CHROMIUM_PATH=<extension-capable Chromium> node test/e2e/local-connector.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { key } = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const id = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
  .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'postora-local-e2e-'));
const pidFile = path.join(directory, 'pid.txt');
const server = path.join(root, 'test', 'helpers', 'fake-stdio-mcp.js');

/** How long the check waits: the worker of an extension sleeps after 30 seconds. */
const WAIT_MS = 40_000;

/** True while the process is running. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const context = await chromium.launchPersistentContext(directory, {
  headless: true,
  executablePath: process.env.CHROMIUM_PATH,
  channel: process.env.CHROMIUM_PATH ? undefined : 'chromium',
  args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
});
try {
  const page = await context.newPage();
  // The panel binds to a session when it opens, and the name of its port
  // carries the id of that session.
  await page.addInitScript(() => {
    const connect = chrome.runtime.connect;
    chrome.runtime.connect = (info) => {
      const name = String(info?.name ?? '');
      if (name.startsWith('panel:')) window.__postoraSession = name.slice('panel:'.length).split(':')[0];
      return connect(info);
    };
  });
  await page.goto(`chrome-extension://${id}/src/sidepanel/index.html`);
  await page.waitForFunction(() => Boolean(window.__postoraSession), { timeout: 30000 });

  // The connector of the check: a program of the test, with the file of its
  // number of process in its environment.
  await page.evaluate(async ([script, pid]) => {
    const { addConnector, setConnectorEnabled } = await import(chrome.runtime.getURL('src/connectors/store.js'));
    const { revision, item } = await addConnector({
      name: 'Local check',
      kind: 'local',
      local: { preset: '', command: 'node', args: [script], cwd: '', envNames: ['POSTORA_FAKE_PID_FILE'] },
      auth: { type: 'none', env: { POSTORA_FAKE_PID_FILE: pid } },
    });
    await setConnectorEnabled(item.id, true, { revision });
    window.__postoraConnector = item.id;
  }, [server, pidFile]);

  // The start asks the card of the user, and the program runs only after the
  // answer.
  const started = page.evaluate(async () => chrome.runtime.sendMessage({
    type: 'connectors-local-start',
    sessionId: window.__postoraSession,
    id: window.__postoraConnector,
  }));
  const allow = page.locator('#approvals .permission-allow').first();
  await allow.waitFor({ state: 'visible', timeout: 60000 });
  await allow.click();
  const answer = await started;
  assert.equal(answer?.ok, true, JSON.stringify(answer));
  const connector = answer.result?.connectors?.find((one) => one.id === undefined || one.name === 'Local check');
  assert.ok(connector, `the connector is not in the state: ${JSON.stringify(answer.result)}`);
  assert.equal(connector.status, 'review', JSON.stringify(connector));
  assert.equal(connector.tools.length, 3, JSON.stringify(connector.tools));

  // The program runs, and the host keeps it while the channel is open.
  const deadline = Date.now() + 30000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(fs.existsSync(pidFile), 'the program of the connector did not start');
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(pid > 0);

  // The worker of an extension sleeps after 30 seconds without an event. The
  // native port has to keep it awake, or the program goes with it.
  await new Promise((resolve) => setTimeout(resolve, WAIT_MS));
  assert.equal(alive(pid), true, 'the program of the connector stopped while the worker was idle');

  console.log('PASS: real Chrome started a local connector behind the card, and the native port kept the worker alive.');
} finally {
  await context.close();
  fs.rmSync(directory, { recursive: true, force: true });
}
