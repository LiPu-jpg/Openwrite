// Gate promotion on reports for exactly the bytes uploaded by the build job.
import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
const directory = resolve(process.argv[2] ?? '.tmp-release-final')
const files = await readdir(directory)
const artifact = files.find(file => /^dsh-openwrite-.*\.tgz$/.test(file))
assert.ok(artifact, 'Missing release artifact')
const manifest = JSON.parse(await readFile(join(directory, artifact + '.manifest.json')))
assert.equal(createHash('sha256').update(await readFile(join(directory, artifact))).digest('hex'), manifest.sha256)
assert.equal(manifest.source.plugin.dirty, false, 'Release source must be clean')
const reports = await Promise.all(files.filter(file => /^release-report-.*\.json$/.test(file)).map(async file => JSON.parse(await readFile(join(directory, file)))))
const nativeRegressions = await Promise.all(files.filter(file => /^packaged-regressions-report-.*\.json$/.test(file)).map(async file => JSON.parse(await readFile(join(directory, file)))))
const required = ['install', 'repeat-install', 'existing-plugin-coexistence', 'native-dependency-load', 'native-backend-project-init', 'project-metadata-update', 'readonly-post-invalidation', 'manuscript-mutation-invalidation', 'backend-auth', 'failed-upgrade-preserves-active', 'rollback', 'uninstall', 'retain-data']
for (const [platform, arch, major] of [['linux', 'x64', 24], ['darwin', 'arm64', 24], ['darwin', 'x64', 24], ['win32', 'x64', 24], ['linux', 'x64', 22], ['linux', 'x64', 26]]) {
  // A report with no `host` must not satisfy an arbitrary platform leg: it
  // cannot prove which host it ran on, so it is not evidence for this one.
  const report = reports.find(r => r.installSource === 'release' && typeof r.host === 'string' && r.host === manifest.host && r.platform === platform && r.arch === arch && Number(r.node.match(/^v(\d+)/)?.[1]) === major)
  assert.ok(report, `Missing ${platform}/${arch}/Node ${major}`)
  assert.equal(report.status, 'passed')
  assert.equal(report.artifactSha256, manifest.sha256, 'Platform tested different artifact')
  for (const check of required) assert.ok(report.checks.includes(check), `Missing check: ${check}`)
  assert.ok(report.checks.includes('native-browser-launch'), 'Missing browser acceptance')
  assert.ok(report.checks.includes('browser-project-metadata'), 'Missing metadata browser acceptance')
  const regression = nativeRegressions.find(r => r.platform === platform && r.arch === arch && Number(r.node.match(/^v(\d+)/)?.[1]) === major)
  assert.equal(regression?.status, 'passed', `Missing packaged regressions for ${platform}/${arch}/Node ${major}`)
  assert.equal(regression.artifactSha256, manifest.sha256, 'Native regressions tested different artifact')
  for (const check of ['durable-preset-identities', 'offline-profile-upgrade', 'managed-runtime']) {
    assert.ok(regression.checks.includes(check), `Native regressions missing ${check}`)
  }
}
const alpha = reports.find(r => r.host === '0.1.5-alpha.1' && r.platform === 'linux' && r.arch === 'x64')
assert.equal(alpha?.status, 'passed', 'Exact alpha host compatibility must pass')
assert.equal(alpha.artifactSha256, manifest.sha256, 'Alpha host tested different artifact')
for (const check of [...required, 'host-service-versions', 'native-browser-launch']) assert.ok(alpha.checks.includes(check), `Alpha missing check: ${check}`)
const source = reports.find(r => typeof r.installSource === 'string' && r.installSource.startsWith('github:'))
assert.equal(source?.status, 'passed', 'GitHub source installation must pass')
for (const check of required) assert.ok(source.checks.includes(check), `Source missing check: ${check}`)
const clientReports = await Promise.all(files.filter(file => /^client-report-.*\.json$/.test(file)).map(async file => JSON.parse(await readFile(join(directory, file)))))
for (const host of ['0.1.2-rc.1', '0.1.5-alpha.1', '0.1.7-rc.2', '0.2.0-rc.2', '0.2.1-rc.2', '0.2.1-rc.3', '0.2.1-rc.4', '0.2.1-rc.5', '0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.3', '0.2.2-rc.4', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.3.0-rc.5', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-alpha.3', '0.4.0-rc.1']) {
  const report = clientReports.find(r => r.host === host)
  assert.equal(report?.status, 'passed', `Missing client acceptance for ${host}`)
  assert.equal(report.artifactSha256, manifest.sha256, 'Client tested different artifact')
  for (const check of ['version-gates-without-exemptions', 'client-activation', 'preset-selection', 'workspace-navigation', 'workbench-tabs', 'workbench-render', 'other-plugin-preserved']) {
    assert.ok(report.checks.includes(check), `${host} client missing check: ${check}`)
  }
}
const mobileReports = await Promise.all(files.filter(file => /^mobile-browser-report-.*\.json$/.test(file)).map(async file => JSON.parse(await readFile(join(directory, file)))))
for (const engine of ['chromium', 'webkit']) {
  const report = mobileReports.find(report => report.engine === engine)
  assert.equal(report?.status, 'passed', `Missing mobile browser regression: ${engine}`)
  assert.equal(report.artifactSha256, manifest.sha256, 'Mobile Core tested different artifact')
  assert.equal(report.coreInputs, 'packaged-wheel')
  assert.equal(report.nativeInputs, 'checkout-source-matched-to-package')
  assert.equal(report.realDevice, false, 'Browser fixtures do not certify a physical phone')
  for (const check of ['native-pending-ime-pagehide', 'native-hidden-draft-flush', 'touch-selection-preserved', 'blob-download', 'small-viewports-and-hidden-drawers', 'core-pagehide-recovery', 'late-save-keeps-document-owner', 'recovery-reload-and-version-conflict', 'explicit-recovery-restores-editor', 'manual-save-flush-and-workspace-binding', 'newer-input-during-save-retained', 'core-small-viewports']) {
    assert.ok(report.checks.includes(check), `${engine} missing ${check}`)
  }
}
const result = { status: 'passed', artifact, sha256: manifest.sha256, host: manifest.host, source: manifest.source, workflow: process.env.GITHUB_RUN_ID ? `https://github.com/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : null, reports, clientReports, nativeRegressions, mobileReports, realModelValidation: { status: 'not-run', modelCalls: 0, countedAsPassed: false } }
await writeFile(join(directory, 'release-acceptance.json'), JSON.stringify(result, null, 2) + '\n')
await writeFile(join(directory, 'SHA256SUMS'), `${manifest.sha256}  ${artifact}\n`)
console.log(`Release gate passed: ${artifact} ${manifest.sha256}`)
