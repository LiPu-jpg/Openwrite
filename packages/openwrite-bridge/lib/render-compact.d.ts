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
/**
 * `novel_doc`: Strip redundant `workspace` mirror on `create`, and bound huge
 * document bodies (`src/outline.md` at 200+ chapters, giant chapters, or
 * rolling continuity logs under `data/world/`) to <= 28 KB UTF-8 while always
 * preserving `path`, `version`, `revision`, `document_id`, and `writing_units`.
 */
export declare function renderDocCompact(value: unknown): TextBlock;
/**
 * `novel_reading_packet`: A multi-chapter packet (e.g. 10–20 chapters) easily
 * reaches 200–400 KB on long novels. Preserve every document's identity,
 * revision, status, and navigation pointers; give the anchor chapter generous
 * prose budget and split remaining budget across neighbors (tail for preceding,
 * head for following).
 */
export declare function renderReadingPacketCompact(value: unknown): TextBlock;
/**
 * `novel_manuscript_acceptance`: At 200+ chapters the per-chapter acceptance
 * table exceeds 100 KB. Keep summary counts, missing/stale/conflict lists, and
 * compact chapter rows (prioritizing non-current/stale rows + most recent 30).
 */
export declare function renderManuscriptAcceptanceCompact(value: unknown): TextBlock;
/**
 * `novel_manuscript_import_action`: Importing 200+ chapters attaches full
 * chapter prose inside `preview.chapters` (1–3 MB!). Strip prose bodies down
 * to concise excerpts while keeping `operation`, `preview.revision`, counts,
 * stage statuses, and windowed chapter headers so confirm/run stays inline.
 */
export declare function renderManuscriptImportCompact(value: unknown): TextBlock;
/**
 * `novel_search`: Keep every hit's path/line/revision/score/retrieval metadata
 * intact even at `limit=50`, bounding verbose `excerpt`/`snippet` blocks.
 */
export declare function renderSearchCompact(value: unknown): TextBlock;
/**
 * `novel_task`: Compact both `list` (up to 100 tasks) and `get` (completed
 * write/review/import/benchmark tasks with huge nested payloads).
 */
export declare function renderTaskCompact(value: unknown): TextBlock;
/**
 * `novel_model_benchmark`: Keep scoreboard, rankings, gate verdicts, timings,
 * and comparison summary intact while clipping raw multi-thousand-word
 * candidate drafts and verbose per-criterion traces.
 */
export declare function renderBenchmarkCompact(value: unknown): TextBlock;
/**
 * `novel_assets`: Strip redundant `workspace` mirror and compact large asset
 * inventories (50–200 characters/worlds) while keeping id/name/kind/tier/summary.
 */
export declare function renderAssetsCompact(value: unknown): TextBlock;
/**
 * `novel_scene_migration`, `novel_chapter_scenes`, `novel_scene`: Strip
 * redundant `workspace` and window 200+ chapter migration previews cleanly.
 */
export declare function renderSceneCompact(value: unknown): TextBlock;
/**
 * Universal spill-proof fallback renderer for all remaining `novel_*` tools.
 * 1. Strips redundant `workspace` / `continuity` mirror blobs on mutations.
 * 2. Returns pretty-printed JSON untouched whenever <= 28 KB UTF-8.
 * 3. Progressively bounds oversized string leaves and large arrays so NO tool
 *    out of all 56 can ever overflow DSH 0.4.0's inline spill threshold even
 *    on 1M–2M word novels.
 */
export declare function renderBoundedJson(value: unknown, budget?: number): TextBlock;
export {};
