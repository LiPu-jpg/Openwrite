/**
 * Spill-resilient JSON parser for DSH 0.4.0+ tool result views.
 *
 * When `@deepseek-ai/dsh-spill-policy` caps an oversized tool payload
 * (`maxInlineTokens`), it replaces the middle of the pretty-printed JSON text
 * with `\n\n[...]\n\n` and appends a trailing spill storage notice. Plain
 * `JSON.parse` then throws `SyntaxError`, which would drop structured cards
 * back to broken raw JSON and falsely flag passed reviews as errors.
 *
 * This module first tries strict `JSON.parse`, and when that fails on a
 * spilled/truncated JSON object, recursively recovers every complete
 * `"key": value` entry (and complete elements of any truncated array) from the
 * retained prefix before the spill gap.
 */

const SPILL_GAP = '\n\n[...]\n\n'
const MAX_RECOVERY_DEPTH = 6

/** Detect whether a flattened tool result contains a DSH spill-policy gap or notice. */
export function isSpilledToolOutput(text: string): boolean {
  return text.includes(SPILL_GAP)
    || /\n\n\([^)]*(?:stored at:|truncated|omitted)/i.test(text)
}

function skipWs(source: string, index: number): number {
  let i = index
  while (i < source.length && /\s/.test(source[i]!)) i += 1
  return i
}

/** Parse a JSON string token starting at `index` (which must be `"`). */
function scanJsonString(source: string, index: number): { value: string; next: number } | null {
  if (source[index] !== '"') return null
  let i = index + 1
  let escaped = false
  while (i < source.length) {
    const ch = source[i]!
    if (escaped) {
      escaped = false
    } else if (ch === '\\') {
      escaped = true
    } else if (ch === '"') {
      try {
        return { value: JSON.parse(source.slice(index, i + 1)) as string, next: i + 1 }
      } catch {
        return null
      }
    }
    i += 1
  }
  return null
}

/** Find the closing index (inclusive) of a `{...}` or `[...]` value starting at `index`. */
function findBalancedEnd(source: string, index: number): number {
  const open = source[index]
  const close = open === '{' ? '}' : open === '[' ? ']' : ''
  if (close === '') return -1
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = index; i < source.length; i += 1) {
    const ch = source[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === open) {
      depth += 1
    } else if (ch === close) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** Parse a complete JSON value at `index`, or recursively recover a truncated container. */
function scanJsonValue(source: string, index: number, depth: number): { value: unknown; next: number; complete: boolean } | null {
  const i = skipWs(source, index)
  if (i >= source.length) return null
  const ch = source[i]!
  if (ch === '"') {
    const parsed = scanJsonString(source, i)
    return parsed === null ? null : { value: parsed.value, next: parsed.next, complete: true }
  }
  if (ch === '{' || ch === '[') {
    const end = findBalancedEnd(source, i)
    if (end >= 0) {
      try {
        return { value: JSON.parse(source.slice(i, end + 1)) as unknown, next: end + 1, complete: true }
      } catch {
        // Fall through to partial recovery if the slice itself contains corruption.
      }
    }
    if (depth >= MAX_RECOVERY_DEPTH) return null
    if (ch === '{') {
      const partial = recoverObject(source, i, depth + 1)
      return partial === null ? null : { value: partial, next: source.length, complete: false }
    }
    const partial = recoverArray(source, i, depth + 1)
    return partial === null ? null : { value: partial, next: source.length, complete: false }
  }
  const rest = source.slice(i)
  const literal = /^(true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)(?=[\s,}\]]|$)/.exec(rest)
  if (literal !== null) {
    try {
      return { value: JSON.parse(literal[1]!) as unknown, next: i + literal[1]!.length, complete: true }
    } catch {
      return null
    }
  }
  return null
}

function recoverArray(source: string, start: number, depth: number): unknown[] | null {
  if (source[start] !== '[') return null
  const items: unknown[] = []
  let i = skipWs(source, start + 1)
  while (i < source.length) {
    if (source[i] === ']') break
    const entry = scanJsonValue(source, i, depth)
    if (entry === null) break
    items.push(entry.value)
    if (!entry.complete) break
    i = skipWs(source, entry.next)
    if (source[i] === ',') i = skipWs(source, i + 1)
    else break
  }
  return items.length > 0 ? items : null
}

function recoverObject(source: string, start: number, depth: number): Record<string, unknown> | null {
  if (source[start] !== '{') return null
  const out: Record<string, unknown> = {}
  let i = skipWs(source, start + 1)
  while (i < source.length) {
    if (source[i] === '}') break
    const key = scanJsonString(source, i)
    if (key === null) break
    i = skipWs(source, key.next)
    if (source[i] !== ':') break
    i = skipWs(source, i + 1)
    const entry = scanJsonValue(source, i, depth)
    if (entry === null) break
    out[key.value] = entry.value
    if (!entry.complete) break
    i = skipWs(source, entry.next)
    if (source[i] === ',') i = skipWs(source, i + 1)
    else break
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * Parse a tool result JSON string, gracefully recovering structured fields from
 * the retained prefix when DSH `spill-policy` truncated the middle of the payload.
 */
export function parseSpillSafeJson(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === '') return null
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    // Only attempt partial recovery on truncated/spilled JSON objects.
  }
  if (!trimmed.startsWith('{')) return null
  const gapIndex = trimmed.indexOf(SPILL_GAP)
  const head = gapIndex >= 0 ? trimmed.slice(0, gapIndex) : trimmed
  return recoverObject(head, 0, 0)
}
