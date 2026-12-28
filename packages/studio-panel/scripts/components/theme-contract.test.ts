import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const themeRoot = dirname(require.resolve('@deepseek-ai/dsh-client-ui-theme/package.json'))
// rc.1 embeds the token stylesheet into the public bootstrap entry.
const theme = readFileSync(join(themeRoot, 'lib/index.js'), 'utf8') + readFileSync(join(themeRoot, 'lib/client.js'), 'utf8')
const provided = new Set([...theme.matchAll(/(--dsw-alias-[\w-]+)\s*:/g)].map(match => match[1]))
const clientDirectory = join(dirname(fileURLToPath(import.meta.url)), '../../src/client')

describe('installed dsh theme contract', () => {
  it('resolves every semantic color used by the workbenches against the installed theme', () => {
    // A missing variable silently removes the whole declaration in browsers:
    // the previous border-l / state-info aliases erased borders and focus rings.
    expect(provided.size).toBeGreaterThan(50)
    const missing: string[] = []
    for (const file of readdirSync(clientDirectory).filter(name => /\.(css|tsx?)$/.test(name))) {
      const source = readFileSync(join(clientDirectory, file), 'utf8')
      const used = new Set([...source.matchAll(/--dsw-alias-[\w-]+/g)].map(match => match[0]))
      for (const token of used) {
        if (!provided.has(token)) missing.push(`${file}: ${token}`)
      }
    }
    expect(missing, 'Use semantic tokens exported by the installed dsh theme.').toEqual([])
  })

  it('defines every CSS Module class name referenced by client TSX components', () => {
    const missingClasses: string[] = []
    for (const file of readdirSync(clientDirectory).filter(name => name.endsWith('.tsx'))) {
      const source = readFileSync(join(clientDirectory, file), 'utf8')
      const importMatch = source.match(/import\s+(\w+)\s+from\s+['"]\.\/([^'"]+\.module\.css)['"]/)
      if (importMatch === null) continue
      const [, ident, cssFile] = importMatch
      if (ident === undefined || cssFile === undefined) continue
      const cssSource = readFileSync(join(clientDirectory, cssFile), 'utf8')
      const defined = new Set([...cssSource.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g)].map(match => match[1]))
      const used = new Set([...source.matchAll(new RegExp(`\\b${ident}\\.([A-Za-z_][A-Za-z0-9_-]*)`, 'g'))].map(match => match[1]))
      for (const name of used) {
        if (!defined.has(name)) missingClasses.push(`${file} -> ${cssFile}.${name}`)
      }
    }
    expect(missingClasses, 'Every css.<class> reference must exist in its imported CSS Module.').toEqual([])
  })

  it('avoids bare non-token hex colors in client CSS modules so Dark Mode never breaks', () => {
    const stripDswVars = (input: string): string => {
      let out = ''
      let i = 0
      while (i < input.length) {
        if (input.startsWith('var(--dsw-', i)) {
          let depth = 1
          i += 'var('.length
          while (i < input.length && depth > 0) {
            if (input[i] === '(') depth += 1
            else if (input[i] === ')') depth -= 1
            i += 1
          }
        } else {
          out += input[i]
          i += 1
        }
      }
      return out
    }
    const violations: string[] = []
    for (const file of readdirSync(clientDirectory).filter(name => name.endsWith('.module.css'))) {
      const lines = readFileSync(join(clientDirectory, file), 'utf8').split('\n')
      for (const [index, line] of lines.entries()) {
        const stripped = stripDswVars(line.replace(/\/\*.*?\*\//g, ''))
        if (/#[0-9a-fA-F]{3,8}\b/.test(stripped)) {
          violations.push(`${file}:${index + 1}: ${line.trim()}`)
        }
      }
    }
    expect(violations, 'Use --dsw-* semantic tokens instead of bare hex colors in CSS modules.').toEqual([])
  })
})
