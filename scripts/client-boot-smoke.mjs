// Real browser boot against an independently installed host, without models
// or runtime preparation. Every profile and preset write stays temporary.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, symlink, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { x as extract } from 'tar'

const root = fileURLToPath(new URL('../', import.meta.url))
const cli = resolve(process.argv.find(arg => arg.startsWith('--host-cli='))?.slice(11)
  ?? join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'))
const hostVersion = JSON.parse(await readFile(join(cli, '../../package.json'))).version
const temporary = await mkdtemp(join(tmpdir(), 'openwrite-client-boot-'))
const home = join(temporary, 'dsh')
const profile = join(home, 'profiles/web')
const require = createRequire(join(root, 'packages/studio-panel/package.json'))
const expected = ['@dsh-novel/studio-panel']
const errors = []
// A failing response is a failure: printing it and passing anyway let a broken
// route (404/500 on the companion status, the config route, the API proxy, or any
// bundled asset) leave the gate green.
const httpFailures = []
const artifact = process.argv.find(arg => arg.endsWith('.tgz'))
let host, browser
let log = ''
try {
  let plugin = root
  if (artifact) {
    const staging = join(temporary, 'artifact')
    await mkdir(staging)
    await extract({ file: resolve(artifact), cwd: staging })
    plugin = join(staging, 'package')
    // Runtime dependencies come from this locked checkout; host peers resolve
    // through DSH's own runtime resolver, as they do in an installed profile.
    // The packed bundle's own dependencies are replaced as one tree so this
    // fixture can keep using the checkout's locked runtime dependencies.
    await rm(join(plugin, 'node_modules'), { recursive: true, force: true })
    await symlink(join(root, 'node_modules'), join(plugin, 'node_modules'), 'junction')
  }
  await mkdir(join(profile, 'node_modules'), { recursive: true })
  await symlink(plugin, join(profile, 'node_modules/dsh-openwrite'), 'junction')
  const other = join(profile, 'node_modules/openwrite-coexist-fixture')
  await mkdir(other)
  await writeFile(join(other, 'package.json'), JSON.stringify({
    name: 'openwrite-coexist-fixture', version: '1.0.0', type: 'module', main: 'index.mjs',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }))
  await writeFile(join(other, 'cordis.patch.yml'), '- insert:\n    - id: coexist\n      name: openwrite-coexist-fixture\n')
  await writeFile(join(other, 'index.mjs'), `export function apply(ctx) {
    ctx.inject(['webServer'], c => c.effect(() => c.webServer.register({
      kind: 'exact', path: '/openwrite-coexist-fixture',
      handler: (_req, res) => { res.writeHead(200); res.end(JSON.stringify({
        available: true, connection: !!c.get('connection'),
        subagents: !!c.get('subagents'), tools: !!c.get('tools'),
      })); },
    })));
  }`)
  const manifest = { name: 'openwrite-client-test', private: true,
    dependencies: { 'dsh-openwrite': 'file:' + plugin, 'openwrite-coexist-fixture': 'file:' + other },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-openwrite', 'openwrite-coexist-fixture'] } },
  }
  await writeFile(join(profile, 'package.json'), JSON.stringify(manifest))
  const server = createServer()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const port = server.address().port
  await new Promise(done => server.close(done))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)/i.test(key) && !key.startsWith('DSH_')
    && !['NODE_OPTIONS', 'NODE_PATH'].includes(key)))
  Object.assign(env, { DSH_HOME: home, CI: '1', SSH_CONNECTION: '1' })
  host = spawn(process.execPath, [cli, 'web', '--no-open', '--port', String(port)], {
    cwd: temporary, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (const stream of [host.stdout, host.stderr]) stream.on('data', bytes => { log = (log + bytes).slice(-60000) })
  let login
  for (let count = 0; count < 120; count++) {
    login = log.match(new RegExp(`http://(?:127\\.0\\.0\\.1|localhost):${port}/?\\?[^\\s\\u001b]+`))?.[0]
    if (login) break
    assert.equal(host.exitCode, null, 'host exited before readiness')
    await delay(250)
  }
  assert.ok(login, 'host login URL unavailable')
  assert.doesNotMatch(log, /disabling profile plugin row|did not activate|incompatible with dsh/)
  browser = await require('@playwright/test').chromium.launch({ headless: true })
  const page = await browser.newPage()
  page.on('response', response => {
    if (response.status() >= 400 && response.status() !== 428) {
      const failure = `${response.status()} ${new URL(response.url()).pathname}`
      httpFailures.push(failure)
      console.error('Unexpected HTTP response:', failure)
    }
  })
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error' && !message.text().includes('status of 428 (Precondition Required)')) errors.push(message.text()) })
  await page.goto(login)
  await page.getByRole('button', { name: /^(Continue|继续)$/ }).click()
  // 0.2.0 asks for a model next; 0.2.1 lands straight in a dismissible
  // credential prompt. Neither path may reach a model in this test.
  const configureLater = page.getByRole('button', { name: /^(Configure later|稍后配置)$/ })
  await configureLater.first().waitFor({ timeout: 3000 }).catch(() => {})
  if (await configureLater.first().isVisible().catch(() => false)) await configureLater.first().click()
  const getStarted = page.getByRole('dialog').filter({ hasText: /^(?:Get started|开始使用)/ })
  await getStarted.first().waitFor({ timeout: 3000 }).catch(() => {})
  if (await getStarted.first().isVisible().catch(() => false)) {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
    if (await getStarted.first().isVisible().catch(() => false)) await getStarted.first().locator('button').first().click()
  }
  assert.equal(await page.getByRole('button', { name: /^(?:Open OpenWrite|OpenWrite|打开 OpenWrite)$/ }).count(), 0, 'bottom-left launcher must be removed')
  const entries = await page.evaluate(() => window.__DSH_BOOT__.entries.map(entry => entry.id))
  for (const id of expected) assert.ok(entries.includes(id), `${id}: missing client boot entry; actual entries: ${entries.join(', ')}`)
  const hostServices = await page.evaluate(async () => (await fetch('/openwrite-coexist-fixture')).json())
  assert.equal(hostServices.available, true)
  // The companion status route must answer and carry the shape the panel reads.
  // A route that 404s or drifts silently deletes the workbench's companion section.
  const companionResponse = await page.evaluate(async () => {
    const response = await fetch('/studio-panel/companions')
    return { status: response.status, body: response.ok ? await response.json() : null }
  })
  assert.equal(companionResponse.status, 200, 'the companion status route answers')
  assert.equal(typeof companionResponse.body?.host, 'string')
  for (const key of ['dog', 'ops', 'freeModel']) {
    const entry = companionResponse.body?.[key]
    assert.equal(typeof entry?.installed, 'boolean', `${key}.installed`)
    assert.equal(typeof entry?.usable, 'boolean', `${key}.usable`)
  }
  // Real preset selection, retention and slot mounting; the backend's runtime
  // readiness is a fixture here (runtime install has its own release gate).
  await page.route('**/studio-panel/runtime', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ phase: 'ready' }),
  }))
  await page.route('**/studio-panel/api/**', route => route.fulfill({
    status: 428, contentType: 'application/json',
    body: JSON.stringify({ code: 'WORKSPACE_NOT_INITIALIZED', error: 'Project not initialized' }),
  }))
  await mkdir(join(temporary, 'novel'))
  const novelPath = join(temporary, 'novel')
  await page.getByRole('button', { name: /^(Add workspace|添加工作区)$/ }).click()
  const directoryDialog = page.getByRole('dialog').last()
  await directoryDialog.waitFor({ state: 'visible', timeout: 10000 })
  await directoryDialog.getByRole('button', { name: /^(Edit path|编辑路径)$/ }).click()
  const pathField = directoryDialog.locator('input').first()
  await pathField.fill(novelPath)
  await pathField.press('Enter')
  await directoryDialog.getByRole('button', { name: /^(Open|打开)$/ }).click()
  await directoryDialog.waitFor({ state: 'hidden', timeout: 10000 })

  const presetButton = page.locator('[data-slot="conversation.hero.agentPreset"] button').first()
  const presetItem = page.getByText('OpenWrite 创作', { exact: true }).first()
  await presetButton.waitFor({ state: 'visible', timeout: 10000 })
  // The host can rebuild the hero or dismiss the preset popover while asynchronous
  // workspace / preset registration settles. Re-open the popover if the menu item
  // detaches or vanishes before the click selects the preset.
  const presetDeadline = Date.now() + 60_000
  let presetSelected = false
  let lastPresetError = null
  while (Date.now() < presetDeadline) {
    if (await page.getByRole('tab', { name: /^(创作|Create|Creation)$/ }).isVisible().catch(() => false)) {
      presetSelected = true
      break
    }
    if (!await presetItem.isVisible().catch(() => false)) {
      if (await presetButton.isVisible().catch(() => false)) {
        await presetButton.click({ timeout: 5_000 }).catch(() => {})
      }
    }
    try {
      await presetItem.waitFor({ state: 'visible', timeout: 3_000 })
      await presetItem.click({ force: true, timeout: 3_000 })
      await page.getByRole('tab', { name: /^(创作|Create|Creation)$/ }).waitFor({ timeout: 5_000 })
      presetSelected = true
      break
    } catch (error) {
      lastPresetError = error
      await page.waitForTimeout(250)
    }
  }
  if (!presetSelected) {
    console.error('Workbench UI:', await page.locator('body').innerText().catch(() => ''))
    console.error('Errors:', errors)
    throw lastPresetError ?? new Error('Timed out selecting OpenWrite 创作 preset')
  }
  for (const name of [/^(创作|Create|Creation)$/, /^(资料|Library)$/, /^(任务|Tasks)$/]) {
    try { await page.getByRole('tab', { name }).waitFor({ timeout: 5000 }) }
    catch (error) { console.error('Workbench UI:', await page.locator('body').innerText()); console.error('Errors:', errors); throw error }
  }
  // Activation contributes an empty-session activity snapshot; the host keeps
  // the author's selected tab. Verify the actual workbench after selecting it.
  await page.getByRole('tab', { name: /^(创作|Create|Creation)$/ }).click()
  await page.getByRole('tab', { name: /^(创作|Create|Creation)$/, selected: true }).waitFor()
  await page.getByRole('textbox', { name: /^(搜索章节|Search chapters)$/ }).fill('browser acceptance')
  assert.equal(await page.getByRole('textbox', { name: /^(搜索章节|Search chapters)$/ }).inputValue(), 'browser acceptance')
  assert.deepEqual(httpFailures, [], 'no request failed during the browser acceptance')
  assert.deepEqual(errors, [], 'client initialization and render errors')

  assert.deepEqual(httpFailures, [], 'no request failed during the browser acceptance')
  assert.deepEqual(errors, [], 'client initialization and render errors')
  for (const name of [/^(创作|Create|Creation)$/, /^(资料|Library)$/, /^(任务|Tasks)$/]) {
    try { await page.getByRole('tab', { name }).waitFor({ timeout: 5000 }) }
    catch (error) { console.error('Workbench UI:', await page.locator('body').innerText()); console.error('Errors:', errors); throw error }
  }
  // Activation contributes an empty-session activity snapshot; the host keeps
  // the author's selected tab. Verify the actual workbench after selecting it.
  await page.getByRole('tab', { name: /^(创作|Create|Creation)$/ }).click()
  await page.getByRole('tab', { name: /^(创作|Create|Creation)$/, selected: true }).waitFor()
  await page.getByRole('textbox', { name: /^(搜索章节|Search chapters)$/ }).fill('browser acceptance')
  assert.equal(await page.getByRole('textbox', { name: /^(搜索章节|Search chapters)$/ }).inputValue(), 'browser acceptance')
  assert.deepEqual(httpFailures, [], 'no request failed during the browser acceptance')
  assert.deepEqual(errors, [], 'client initialization and render errors')
  assert.deepEqual(httpFailures, [], 'no request failed during the browser acceptance')
  assert.deepEqual(errors, [], 'client initialization and render errors')
  // The preset roster must list the OpenWrite preset exactly once. Release
  // identities (openwrite-0.2.x) are aliases for sessions that still exist;
  // this acceptance home has none, so any extra entry is selector noise
  // (issue #149).
  //
  // The workbench view replaces the host's new-session hero, so the seat that
  // opens the roster never renders here: the active preset shows as the
  // session header's read-only label, and the roster itself is reachable
  // through the host's settings dialog.
  const bodyText = await page.locator('body').innerText()
  const named = bodyText.split('\n').filter(line => line.trim() === 'OpenWrite 创作')
  assert.equal(named.length, 1, `the active preset is named once: ${named.length}`)
  assert.doesNotMatch(bodyText, /历史会话|旧版/, 'no unreferenced release alias reaches the page')
  // The host settings dialog owns the roster, but its entry point is not the
  // same in every host generation: the older ones render a settings trigger,
  // while the newest put settings behind the account menu. The roster is read
  // where the host offers it; the page-level check above holds everywhere.
  const settingsTrigger = page.locator('[data-slot="settings.trigger"] button, [data-slot="settings.trigger"]').first()
  if (await settingsTrigger.count() > 0) {
    await settingsTrigger.click({ timeout: 10_000 })
    const roster = page.getByRole('dialog').last()
    await roster.waitFor({ state: 'visible', timeout: 10_000 })
    const rosterText = await roster.innerText()
    const rosterLines = rosterText.split('\n').map(line => line.trim()).filter(Boolean)
    const rosterIndex = rosterLines.findIndex(line => /^(Agent presets|智能体预设)$/.test(line))
    assert.ok(rosterIndex >= 0, `the host settings dialog exposes the agent preset roster: ${rosterLines.slice(0, 8).join(' | ')}`)
    const rosterEntries = rosterLines.filter(line => line === 'OpenWrite')
    assert.equal(rosterEntries.length, 1, `the preset roster lists OpenWrite once: ${rosterEntries.length}`)
    assert.doesNotMatch(rosterText, /历史会话|旧版/, 'no unreferenced release alias reaches the roster')
    await page.keyboard.press('Escape')
    await roster.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
  }
  assert.deepEqual(JSON.parse(await readFile(join(profile, 'package.json'))).dsh.profile.bundles, manifest.dsh.profile.bundles)
  const result = { status: 'passed', host: hostVersion,
    artifactSha256: artifact ? createHash('sha256').update(await readFile(resolve(artifact))).digest('hex') : null,
    clients: expected, checks: [
      'version-gates-without-exemptions', 'client-activation', 'no-sidebar-launcher', 'native-workspace-entry', 'preset-selection', 'preset-selector-single-entry', 'workspace-navigation', 'workbench-tabs', 'workbench-render', 'other-plugin-preserved',
    ], backend: 'readiness-and-uninitialized-workspace-fixture', modelCalls: 0 }
  const report = process.argv.find(arg => arg.startsWith('--report='))?.slice(9)
  if (report) await writeFile(resolve(report), JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result))
} catch (error) {
  console.error('Host diagnostics:', log.replace(/https?:\/\/[^\s\u001b]+/g, '[URL]'))
  throw error
} finally {
  await browser?.close()
  if (host && host.exitCode === null && host.signalCode === null) {
    const exited = new Promise(done => host.once('exit', done))
    host.kill('SIGTERM')
    await Promise.race([exited, delay(5000)])
    if (host.exitCode === null && host.signalCode === null) { host.kill('SIGKILL'); await exited }
  }
  await rm(temporary, { recursive: true, force: true })
}
