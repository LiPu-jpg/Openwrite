import { readFileSync, realpathSync } from 'node:fs'
import { open, readFile, readdir, stat, mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { zstdDecompressSync } from 'node:zlib'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load, Type, JSON_SCHEMA } from 'js-yaml'
import { detectCompanions, hostPackageRoot, hostPackageRootInAncestors } from './companions.mjs'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

// Preserve Loader expressions; evaluating them here loses the preset's baseUrl
// and entry-local realm. This is the host's entry-list !!js wire representation.
const schema = JSON_SCHEMA.extend(new Type('tag:yaml.org,2002:js', {
  kind: 'scalar', resolve: value => typeof value === 'string',
  construct: value => ({ __jsExpr: value }),
}))

export const stablePresetId = 'openwrite'

// These released identities are durable session references, even after their
// package-managed directories have been removed by older plugin versions. They
// are the safety net used when the session store cannot be read; the live alias
// set follows the sessions that actually reference them (see below).
/**
 * Every released identity on the current `major.minor` line.
 *
 * Derived from the package version rather than a hardcoded count: `{ length: 29 }`
 * could only ever express `0.2.x`, so a move to 0.3.0 or 1.0.0 structurally could
 * not produce the new identity and the durable-resume safety net would silently
 * omit it.
 */
const releaseVersion = JSON.parse(await readFile(new URL('package.json', import.meta.url), 'utf8')).version
const releaseLine = /^(\d+)\.(\d+)\.(\d+)/.exec(String(releaseVersion || ''))
export const legacyPresetIds = releaseLine === null
  ? []
  : Array.from({ length: Number(releaseLine[3]) }, (_, i) => `openwrite-${releaseLine[1]}-${releaseLine[2]}-${i + 1}`)

/** One released versioned preset identity, including any pre-release suffix. */
const versionedPresetId = /^openwrite-\d+-\d+-\d+(?:-[a-z0-9-]+)?$/

/** Session log artifacts, in both encodings the host persistence backend writes. */
const sessionLogSuffixes = ['.jsonl.zstd', '.jsonl']

/** A session header is the first frame of its log; a bounded prefix reads it. */
const headerPrefixBytes = 256 * 1024

/**
 * Name an alias after the release it restores. A bare id is an internal detail
 * that leaves dozens of identically prefixed entries in the preset selector.
 */
export function legacyAliasName(id, name) {
  if (!versionedPresetId.test(id)) return `${name}（历史会话 ${id}）`
  return `${name}（旧版 ${id.replace(/^openwrite-/, '').replaceAll('-', '.')} · 仅用于恢复历史会话）`
}

async function collectSessionLogs(root) {
  const logs = []
  const walk = async directory => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (sessionLogSuffixes.some(suffix => entry.name.endsWith(suffix))) logs.push(path)
    }
  }
  await walk(root)
  return logs
}

/**
 * A digest over every log's identity, not just {count, newest mtime}: deleting
 * one session and adding another in the same second keeps that pair unchanged
 * and would serve a stale alias set (a missing id, a lingering one). Stats only,
 * so this stays cheap enough to re-derive on every start.
 */
async function fingerprintLogs(logs) {
  const hash = createHash('sha256')
  const rows = []
  for (const path of logs) {
    let info
    try { info = await stat(path) } catch { continue }
    rows.push(`${path}\u0000${Math.round(info.mtimeMs)}\u0000${info.size}\n`)
  }
  rows.sort()
  for (const row of rows) hash.update(row)
  return { files: rows.length, digest: hash.digest('hex') }
}

/** The `agentPreset` a stored session header carries, or undefined when unreadable. */
async function headerPresetId(path) {
  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.alloc(headerPrefixBytes)
    const { bytesRead } = await handle.read(buffer, 0, headerPrefixBytes, 0)
    const head = buffer.subarray(0, bytesRead)
    // node:zlib decodes the leading frame and ignores the appended event frames.
    const text = path.endsWith('.zstd') ? zstdDecompressSync(head).toString('utf8') : head.toString('utf8')
    const header = JSON.parse(text.split('\n', 1)[0])
    return typeof header?.agentPreset === 'string' ? header.agentPreset : undefined
  } finally {
    await handle.close()
  }
}

/**
 * The versioned preset ids stored sessions still reference. Registering every
 * released id instead would fill the new-session selector with entries no
 * session can resume, so the alias set is derived from the session store.
 * Returns null when that store cannot be read at all, which keeps the durable
 * alias list rather than silently dropping historical session resume.
 */
export async function referencedPresetIds(home) {
  const root = join(home, 'sessions')
  let logs
  try {
    logs = await collectSessionLogs(root)
  } catch (error) {
    if (error?.code !== 'ENOENT') return null
    logs = []
  }
  // fingerprintLogs skips logs it cannot stat (a dangling symlink, or one the
  // host prunes mid-scan); a walk that cannot even be listed is the only case
  // that falls back to the durable list.
  const fingerprint = await fingerprintLogs(logs).catch(() => null)
  if (!fingerprint) return null
  const cache = join(home, 'openwrite', 'preset-aliases.json')
  const cached = await readFile(cache, 'utf8').then(JSON.parse).catch(() => null)
  if (cached?.fingerprint?.files === fingerprint.files && cached.fingerprint.digest === fingerprint.digest) {
    return new Set((cached.ids ?? []).filter(id => versionedPresetId.test(id)))
  }
  const ids = new Set()
  for (const path of logs) {
    const id = await headerPresetId(path).catch(() => undefined)
    if (id && versionedPresetId.test(id)) ids.add(id)
  }
  await mkdir(join(home, 'openwrite'), { recursive: true }).catch(() => {})
  await writeFile(cache, JSON.stringify({ fingerprint, ids: [...ids] }) + '\n').catch(() => {})
  return ids
}

/**
 * Rows the running host may not provide.
 *
 * dsh 0.2.2 folded `list_agents` into its module's main entry and dropped the
 * dedicated `./list-agents` subpath export. A row the host cannot resolve
 * makes it refuse the whole preset - the workbench then never mounts - so
 * the row is dropped where the host does not expose it. The main module
 * still registers the tool there.
 */
const hostOptionalRows = new Set([
  '@deepseek-ai/dsh-tool-subagent-control/list-agents',
])

/**
 * Rows removed on newer host lines (e.g. dsh 0.4.0-alpha.1 dropped the
 * workflow and ralph packages). Unlike `hostOptionalRows` above, keep them
 * when no host tree can be located (unit tests / older setups) and drop them
 * whenever the located host package tree positively does not ship them.
 */
const hostVersionDependentRows = new Set([
  '@deepseek-ai/dsh-tool-workflow',
  '@deepseek-ai/dsh-tool-ralph',
])

/**
 * The host's own resolution context.
 *
 * The host imports a preset row's `name` as a bare specifier from inside its
 * own package tree (the cordis loader calls `import(name)` with the loader's
 * own location), so "can the host resolve this row?" has to be asked in the
 * host's context. The plugin's own node_modules are a different tree - in a
 * real profile they do not carry the host's packages at all - so probing
 * there answers for the wrong resolver: it keeps a row the host will refuse.
 *
 * The host is looked for in the order that answers "the host that is running":
 * an explicit entry (the acceptance scripts know the host they installed),
 * the process the plugin runs in (the plugin is loaded by the host), the
 * host installed above that process (the Electron desktop application keeps
 * the host in its own bundle), and the installed profiles.
 */
async function hostResolutionRoot(home, options) {
  const candidates = []
  if (typeof options.hostEntry === 'string') candidates.push(options.hostEntry)
  if (typeof process.argv?.[1] === 'string') candidates.push(process.argv[1])
  for (const profile of await readdir(join(home, 'profiles')).catch(() => [])) {
    candidates.push(join(home, 'profiles', profile, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'index.js'))
  }
  for (const candidate of candidates) {
    const root = await hostPackageRoot(candidate)
    if (root) return root
    // The desktop application starts from an entry no package owns; its host
    // sits in a node_modules above that entry.
    const bundled = await hostPackageRootInAncestors(candidate)
    if (bundled) return bundled
  }
  return null
}

/**
 * The host installation's own `node_modules` boundary.
 *
 * Node's resolver walks up through every enclosing directory, so a host
 * installed inside another project (or a CI runner checkout that pins an older
 * host in its root `node_modules`) would otherwise "find" packages that the
 * enclosing directory owns rather than the running host. Bounding resolution
 * to the host's own `node_modules` tree keeps ancestor installs from leaking
 * removed packages (such as workflow / ralph on dsh 0.4.0+) into the preset.
 */
function hostNodeModulesBoundary(root) {
  const normalized = resolve(root)
  const pnpmMarker = `${sep}node_modules${sep}.pnpm${sep}`
  const pnpmIndex = normalized.lastIndexOf(pnpmMarker)
  if (pnpmIndex !== -1) return normalized.slice(0, pnpmIndex + `${sep}node_modules`.length)
  const nmMarker = `${sep}node_modules${sep}`
  const nmIndex = normalized.lastIndexOf(nmMarker)
  if (nmIndex !== -1) return normalized.slice(0, nmIndex + `${sep}node_modules`.length)
  return normalized
}

function isWithinDirectory(target, boundary) {
  const left = process.platform === 'win32' ? target.toLowerCase() : target
  const right = process.platform === 'win32' ? boundary.toLowerCase() : boundary
  return left === right || left.startsWith(right + sep)
}

/**
 * Rows introduced on newer host lines (dsh 0.2.2+ / 0.4.0+) that mirror the
 * shipped `standard` preset's native capabilities. Each row is injected only
 * when the running host's own package tree resolves it, keeping older hosts
 * (0.1.x / 0.2.1) completely unaffected.
 */
const hostModernAdditiveRows = [
  { id: 'progress-updates', name: '@deepseek-ai/dsh-progress-updates', after: 'persona' },
  { id: 'time-context', name: '@deepseek-ai/dsh-time-context', after: 'agent-instructions' },
  { id: 'tool-schedule', name: '@deepseek-ai/dsh-tool-schedule', after: 'tool-jobs' },
  { id: 'present', name: '@deepseek-ai/dsh-tool-present', after: 'tool-web' },
  { id: 'tool-document', name: '@deepseek-ai/dsh-tool-document', after: 'present' },
]

/**
 * Resolve a module specifier strictly inside the host's own `node_modules`
 * boundary, returning the resolved file path or null when absent / escaped.
 */
function hostResolve(name, root) {
  try {
    const resolved = resolve(createRequire(join(root, 'package.json')).resolve(name))
    const boundary = hostNodeModulesBoundary(root)
    if (isWithinDirectory(resolved, boundary)) return resolved
    try {
      if (isWithinDirectory(realpathSync(resolved), realpathSync(boundary))) return resolved
    } catch { /* realpath unavailable */ }
    return null
  } catch { return null }
}

/**
 * Whether the host can resolve a module specifier from its own package tree.
 *
 * `createRequire` walks the same `node_modules` chain the host's `import()`
 * walks, and the host's packages publish a `default` export condition, so
 * this answers the host's question instead of a near miss of it — while
 * rejecting hits that escaped into an unrelated ancestor `node_modules`.
 */
function hostProvides(name, root) {
  return hostResolve(name, root) !== null
}

/**
 * Whether the host's `dsh-tool-subagent` uses the modern schema (`modelDiscovery`
 * supported and legacy `backgroundMode` removed, introduced in dsh 0.2.2+).
 */
function hostSupportsModernSubagent(root) {
  const entry = hostResolve('@deepseek-ai/dsh-tool-subagent', root)
  if (!entry) return false
  try {
    const source = readFileSync(entry, 'utf8')
    return source.includes('modelDiscovery') && !source.includes('backgroundMode')
  } catch { return false }
}

/**
 * Insert a host-provided additive row right after its anchor row (matching
 * `standard.patch.yml` order), skipping if already present anywhere in `plugins`.
 */
function insertAdditiveRow(plugins, spec) {
  const hasRow = rows => rows.some(row =>
    row.name === spec.name || row.id === spec.id || (row.group && Array.isArray(row.config) && hasRow(row.config)))
  if (hasRow(plugins)) return
  const entry = { id: spec.id, name: spec.name }
  const anchorIndex = plugins.findIndex(row => row.id === spec.after)
  if (anchorIndex !== -1) plugins.splice(anchorIndex + 1, 0, entry)
  else plugins.push(entry)
}

/**
 * Mount dsh-ops into this preset when the companion is installed, its declared
 * host range covers the running host, and it exposes the integration entry.
 */
async function adaptCompanions(plugins, home, options) {
  if (plugins.some(row => row.id === 'openwrite-ops')) return
  let companions = null
  try {
    companions = await detectCompanions(home, options)
  } catch { /* an unreadable home leaves the preset exactly as shipped */ }
  if (!companions?.ops?.usable) return
  plugins.push({ id: 'openwrite-ops', name: 'dsh-openwrite/ops-integration' })
}

export async function presetDefinition(version, modern = false, options = {}) {
  const baseUrl = new URL('./presets/openwrite/', import.meta.url)
  const plugins = load(await readFile(new URL('agent.cordis.yml', baseUrl), 'utf8'), { schema })
  const metadata = load(await readFile(new URL('preset.yml', baseUrl), 'utf8'))
  const home = resolveDshHome()
  if (modern) {
    // The host's tree is found once: every row is judged against the same
    // resolver the host will use for it.
    const root = await hostResolutionRoot(home, options)
    const modernSubagent = root ? hostSupportsModernSubagent(root) : false
    const adapt = rows => {
      const kept = []
      for (const row of rows) {
        // A row the host cannot resolve must not be mounted: the host refuses
        // the whole preset, so the workbench would never come up. The row is
        // therefore dropped unless the host is positively known to provide it.
        // Keeping it on a host that cannot be located is the worse mistake:
        // an unlocated host means the profile is not the one this plugin was
        // installed into (the Electron desktop application keeps the host in
        // its own bundle), and the host that runs the workbench may be a 0.2.2
        // one that dropped the subpath. Losing this one tool is survivable;
        // losing the whole workbench is not.
        if (row.name && hostOptionalRows.has(row.name) && !(root && hostProvides(row.name, root))) continue
        if (row.name && hostVersionDependentRows.has(row.name) && root && !hostProvides(row.name, root)) continue
        // The workflow row is renamed for hosts that ship the PTC variant. Hosts
        // that removed workflow packages entirely (dsh 0.4.0+) provide neither
        // package, so drop the row there rather than breaking preset activation.
        if (row.name === '@deepseek-ai/dsh-workflow-worker-thread') {
          if (root && !hostProvides('@deepseek-ai/dsh-workflow-ptc', root)
            && !hostProvides('@deepseek-ai/dsh-workflow-worker-thread', root)) {
            continue
          }
          row.name = '@deepseek-ai/dsh-workflow-ptc'
        }
        if (row.name === '@deepseek-ai/dsh-tool-subagent' && modernSubagent && row.config && typeof row.config === 'object') {
          delete row.config.backgroundMode
          if (row.config.provider === 'spawn') {
            row.config.modelSelection = true
            row.config.modelDiscovery = true
          }
        }
        if (row.name === '@deepseek-ai/dsh-skill-filesystem') {
          row.config.customSkillDirs = [fileURLToPath(new URL('skills/', baseUrl))]
        }
        if (row.group && Array.isArray(row.config)) {
          adapt(row.config)
          if (row.isolate?.workflowEngine && !row.config.some(child =>
            typeof child?.name === 'string' && (child.name.startsWith('@deepseek-ai/dsh-workflow') || child.name === '@deepseek-ai/dsh-tool-workflow'))) {
            delete row.isolate.workflowEngine
            if (Object.keys(row.isolate).length === 0) delete row.isolate
          }
        }
        kept.push(row)
      }
      rows.splice(0, rows.length, ...kept)
    }
    adapt(plugins)
    if (root) {
      for (const spec of hostModernAdditiveRows) {
        if (hostProvides(spec.name, root)) insertAdditiveRow(plugins, spec)
      }
    }
  }
  await adaptCompanions(plugins, home, options)
  return { ...metadata, id: stablePresetId, order: -1, plugins }
}
