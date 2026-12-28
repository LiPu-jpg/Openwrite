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
/** Detect whether a flattened tool result contains a DSH spill-policy gap or notice. */
export declare function isSpilledToolOutput(text: string): boolean;
/**
 * Parse a tool result JSON string, gracefully recovering structured fields from
 * the retained prefix when DSH `spill-policy` truncated the middle of the payload.
 */
export declare function parseSpillSafeJson(text: string): unknown;
