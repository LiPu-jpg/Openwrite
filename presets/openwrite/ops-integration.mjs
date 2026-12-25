// dsh-ops preset integration. The row that mounts this module is only added
// when dsh-ops is installed, its declared host range covers the running host,
// and it exposes `dsh-ops/integration`. The import resolves from the owning
// profile's node_modules first (supporting pnpm strict isolation) before
// falling back to a bare import, and stays defensive so a companion that
// changed its entry between detection and load degrades to a no-op row rather
// than taking the whole preset composition down.
import { readdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

export const name = '@dsh-novel/openwrite-ops'

async function loadOpsIntegration() {
  const candidates = []
  try {
    const home = resolveDshHome()
    for (const profile of await readdir(join(home, 'profiles')).catch(() => [])) {
      try {
        const fromProfile = createRequire(join(home, 'profiles', profile, 'package.json'))
        candidates.push(fromProfile.resolve('dsh-ops/integration'))
      } catch { /* dsh-ops not installed in this profile */ }
    }
  } catch { /* fall through to bare specifier */ }
  candidates.push('dsh-ops/integration')
  for (const candidate of candidates) {
    try {
      const mod = await import(candidate.startsWith('/') || /^[A-Za-z]:[\\/]/.test(candidate)
        ? pathToFileURL(candidate).href
        : candidate)
      const factory = mod.integration ?? mod.default
      if (typeof factory === 'function') return factory
    } catch { /* try the next candidate */ }
  }
  return null
}

export async function apply(ctx) {
  let integration
  try {
    integration = await loadOpsIntegration()
    if (typeof integration !== 'function') throw new Error('dsh-ops integration unavailable')
  } catch {
    ctx.effect(() => () => {}, 'openwrite-ops: dsh-ops integration unavailable')
    return
  }
  // Bounded file tools plus progressive discovery for the OpenWrite preset.
  // Official file tools stay available (`replaceOfficial: false`), no shell is
  // published (`shell: false`), and the preset's own guidance is not replaced.
  const plugin = integration({
    preset: 'openwrite',
    files: true,
    discovery: true,
    presentation: 'native',
    replaceOfficial: false,
    shell: false,
  })
  try {
    return await plugin.apply(ctx)
  } catch (error) {
    ctx.logger?.warn?.(`openwrite-ops: dsh-ops integration failed to apply: ${error instanceof Error ? error.message : String(error)}`)
    ctx.effect(() => () => {}, 'openwrite-ops: dsh-ops integration failed')
  }
}
