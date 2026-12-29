/**
 * Compact model-facing JSON renderers for large-novel (500k+ char / 100+ chapter)
 * OpenWrite tool outputs so they stay comfortably below DSH 0.4.0's inline
 * `spill-policy` threshold (~45 KB) without dropping actionable revisions,
 * recommendations, active-chapter context, or findings.
 *
 * Raw tool return values from `execute()` are NEVER mutated — only the text
 * representation returned by `output.render()` is compacted when a payload
 * exceeds the inline threshold (or carries redundant mirror blobs like
 * `workspace` / `continuity`).
 */
type TextBlock = [{
    type: 'text';
    text: string;
}];
/**
 * `novel_status`: Studio's `/api/workspace` exceeds 380 KB at 107 chapters
 * because it embeds all chapter review details, operations logs, and full
 * document lists. Compact to project identity, targets, progress, counts,
 * active/recent drafted chapters, and next planned chapters.
 */
export declare function renderStatusCompact(value: unknown): TextBlock;
/**
 * `novel_outline_read`: Keep `path`, `revision`, `drafted_chapters`, `counts`,
 * and `recommendation` at the top; strip UI-only editor flags across 100+
 * chapter nodes; if still over budget (>300 chapters), fold older drafted
 * sections into chapter ranges while keeping recent & planned chapters full.
 */
export declare function renderOutlineCompact(value: unknown): TextBlock;
/**
 * `novel_context_preview`: Studio's `/api/context?include_agent_payload=true`
 * repeats the same ~25 KB assembled context across `markdown`, `agent_payload`,
 * `writer_messages`, `review_payload`, and `document_inventory` (276 KB total).
 * Keep ONE canonical copy (`agent_payload` or `markdown`) plus budget/manifest/
 * excluded_documents/characters so the full context fits inline with zero spill.
 */
export declare function renderContextPreviewCompact(value: unknown): TextBlock;
/**
 * `novel_reading_order`: Strip redundant hashes/metadata per chapter at 100+
 * chapters, and fold middle chapters if a multi-hundred-chapter book still
 * exceeds the inline threshold.
 */
export declare function renderReadingOrderCompact(value: unknown): TextBlock;
/**
 * `novel_foreshadowing`: Strip the redundant full `continuity` and `workspace`
 * snapshots attached by Studio on create/update mutations (~72–380 KB at 100+
 * chapters), preserving `result`, `mutation_summary`, and foreshadowing totals.
 */
export declare function renderForeshadowingCompact(value: unknown): TextBlock;
/**
 * `novel_outline_audit`: At 100+ chapters the per-chapter rows approach DSH's
 * ~45 KB spill threshold; keep totals, functions, foreshadowing debt, drift,
 * and available_groups intact while compacting chapter rows and windowing
 * older chapters when > 60 chapters exceed the inline budget.
 */
export declare function renderOutlineAuditCompact(value: unknown): TextBlock;
/**
 * `novel_continuity`: Keep all foreshadowing, validation, workflows, and graph
 * summaries intact, and bound the 3 `truth` markdown logs to their most recent
 * tail so a 500k–2M word novel never overflows the inline tool budget.
 */
export declare function renderContinuityCompact(value: unknown): TextBlock;
/**
 * `novel_review_chapter`: Strip the redundant `workspace` snapshot AND compact
 * verbose `dog_review`/`dog_delivery` graph mirrors so `ReviewCard` and the
 * model receive every review verdict, score, coverage, and issue cleanly inline.
 */
export declare function renderReviewCompact(value: unknown): TextBlock;
export {};
