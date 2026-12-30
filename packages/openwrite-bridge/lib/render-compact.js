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
const INLINE_BUDGET_BYTES = 28_000;
const STATUS_BUDGET_BYTES = 24_000;
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function text(value) {
    return typeof value === 'string' ? value : '';
}
function byteSize(str) {
    return Buffer.byteLength(str, 'utf8');
}
function clipText(value, maxChars) {
    if (value.length <= maxChars)
        return value;
    return `${value.slice(0, Math.max(0, maxChars - 1))}…`;
}
function tailTextByBytes(value, maxBytes) {
    if (byteSize(value) <= maxBytes)
        return { text: value, truncated: false, originalChars: value.length };
    // Binary-search exact suffix fitting maxBytes UTF-8 cleanly
    let lo = 0;
    let hi = value.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (byteSize(value.slice(mid)) <= maxBytes)
            hi = mid;
        else
            lo = mid + 1;
    }
    const kept = value.slice(lo);
    return {
        text: `…[earlier ${lo} chars omitted; read full file via novel_doc]\n${kept}`,
        truncated: true,
        originalChars: value.length,
    };
}
function headTailByBytes(value, headBytes, tailBytes) {
    if (byteSize(value) <= headBytes + tailBytes + 120)
        return value;
    let lo = 0;
    let hi = value.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (byteSize(value.slice(0, mid)) <= headBytes)
            lo = mid;
        else
            hi = mid - 1;
    }
    const head = value.slice(0, lo);
    let tLo = lo;
    let tHi = value.length;
    while (tLo < tHi) {
        const mid = (tLo + tHi) >> 1;
        if (byteSize(value.slice(mid)) <= tailBytes)
            tHi = mid;
        else
            tLo = mid + 1;
    }
    const tail = value.slice(tLo);
    const omitted = Math.max(0, tLo - lo);
    return `${head}\n\n…[middle ${omitted} chars omitted for inline tool budget]…\n\n${tail}`;
}
function renderBlocks(value, compactJson = false) {
    return [{ type: 'text', text: compactJson ? JSON.stringify(value) : JSON.stringify(value, null, 2) }];
}
/**
 * `novel_status`: Studio's `/api/workspace` exceeds 380 KB at 107 chapters
 * because it embeds all chapter review details, operations logs, and full
 * document lists. Compact to project identity, targets, progress, counts,
 * active/recent drafted chapters, and next planned chapters.
 */
export function renderStatusCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= STATUS_BUDGET_BYTES) {
        return [{ type: 'text', text: pretty }];
    }
    const rawBytes = byteSize(pretty);
    const documents = isRecord(value['documents']) ? value['documents'] : {};
    const manuscript = Array.isArray(documents['manuscript']) ? documents['manuscript'] : [];
    const coreDocs = Array.isArray(documents['core']) ? documents['core'] : [];
    const chaptersRaw = Array.isArray(value['chapters']) ? value['chapters'] : manuscript;
    const compactChapter = (raw) => {
        const ch = isRecord(raw) ? raw : {};
        const review = isRecord(ch['review']) ? ch['review'] : null;
        const out = {
            id: ch['id'] ?? ch['chapter_id'] ?? '',
            title: ch['title'] ?? '',
            path: ch['path'] ?? '',
            status: ch['status'] ?? '',
        };
        if (typeof ch['writing_units'] === 'number')
            out['writing_units'] = ch['writing_units'];
        else if (typeof ch['word_count'] === 'number')
            out['word_count'] = ch['word_count'];
        if (review !== null && (review['score'] !== undefined || review['issues'] !== undefined)) {
            out['review'] = {
                score: review['score'] ?? null,
                issues: review['issues'] ?? 0,
                ...(review['stale'] === true ? { stale: true } : {}),
            };
        }
        return out;
    };
    const drafted = chaptersRaw.filter(c => isRecord(c) && c['status'] !== 'planned' && c['exists'] !== false);
    const planned = chaptersRaw.filter(c => isRecord(c) && (c['status'] === 'planned' || c['exists'] === false));
    const ops = isRecord(value['operations']) ? value['operations'] : null;
    const compactOps = ops === null ? undefined : {
        active_tasks: Array.isArray(ops['tasks'])
            ? ops['tasks'].filter(t => isRecord(t) && ['pending', 'running', 'awaiting_confirmation'].includes(text(t['status']))).slice(0, 10)
            : undefined,
        total_tasks: Array.isArray(ops['tasks']) ? ops['tasks'].length : undefined,
        manuscript_imports_count: Array.isArray(ops['manuscript_imports']) ? ops['manuscript_imports'].length : undefined,
        reference_library_count: Array.isArray(ops['reference_library']) ? ops['reference_library'].length : undefined,
    };
    const compact = {
        version: value['version'],
        initialized: value['initialized'],
        project: value['project'],
        novel: value['novel'],
        active_chapter: value['active_chapter'] ?? value['active_chapter_path'],
        writing_targets: value['writing_targets'],
        progress: value['progress'],
        focus: value['focus'],
        chapter_summary: {
            total: chaptersRaw.length,
            drafted: drafted.length,
            planned: planned.length,
            recent_drafted: drafted.slice(-12).map(compactChapter),
            upcoming_planned: planned.slice(0, 6).map(compactChapter),
        },
        core_documents: coreDocs.map(d => isRecord(d) ? { path: d['path'], title: d['title'] } : d).slice(0, 12),
        ...(value['counts'] !== undefined ? { counts: value['counts'] } : {}),
        ...(compactOps !== undefined ? { operations: compactOps } : {}),
        _compacted: {
            reason: 'large_novel_workspace',
            raw_bytes: rawBytes,
            note: 'Showing recent 12 drafted and next 6 planned chapters. Use novel_outline_read, novel_reading_order, or novel_chapter_work for specific chapters.',
        },
    };
    const out = JSON.stringify(compact, null, 2);
    return [{ type: 'text', text: byteSize(out) > INLINE_BUDGET_BYTES ? JSON.stringify(compact) : out }];
}
/**
 * `novel_outline_read`: Keep `path`, `revision`, `drafted_chapters`, `counts`,
 * and `recommendation` at the top; strip UI-only editor flags across 100+
 * chapter nodes; if still over budget (>300 chapters), fold older drafted
 * sections into chapter ranges while keeping recent & planned chapters full.
 */
export function renderOutlineCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= INLINE_BUDGET_BYTES) {
        return [{ type: 'text', text: pretty }];
    }
    const rawBytes = byteSize(pretty);
    const countNodes = (nodes) => nodes.reduce((sum, item) => sum + 1 + (isRecord(item) && Array.isArray(item['children']) ? countNodes(item['children']) : 0), 0);
    const roots = Array.isArray(value['roots']) ? value['roots'] : [];
    const totalNodes = countNodes(roots);
    const summaryCap = totalNodes > 80 ? 72 : 120;
    const compactNode = (raw, foldMode) => {
        const node = isRecord(raw) ? raw : {};
        const out = {
            id: node['id'],
            kind: node['kind'],
            title: node['title'],
        };
        if (node['kind'] === 'chapter')
            out['status'] = node['status'];
        const summary = text(node['summary']).trim();
        if (summary !== '' && (foldMode === 'none' || node['status'] !== 'drafted')) {
            out['summary'] = clipText(summary, foldMode === 'rangeOnly' ? 48 : summaryCap);
        }
        const children = Array.isArray(node['children']) ? node['children'] : [];
        if (children.length > 0) {
            if (foldMode !== 'none' && children.every(c => isRecord(c) && c['kind'] === 'chapter' && c['status'] === 'drafted') && children.length > 6) {
                const first = isRecord(children[0]) ? children[0] : {};
                const last = isRecord(children[children.length - 1]) ? children[children.length - 1] : {};
                out['drafted_chapter_range'] = `${text(first['id'])}..${text(last['id'])} (${children.length} chapters)`;
                if (foldMode === 'tail') {
                    out['tail_chapters'] = children.slice(-2).map(c => compactNode(c, 'tail'));
                }
            }
            else {
                out['children'] = children.map(c => compactNode(c, foldMode));
            }
        }
        return out;
    };
    const build = (foldMode) => ({
        path: value['path'],
        revision: value['revision'],
        drafted_chapters: value['drafted_chapters'],
        counts: value['counts'],
        recommendation: value['recommendation'],
        roots: roots.map(r => compactNode(r, foldMode)),
        _compacted: {
            reason: foldMode === 'none' ? 'large_outline_stripped_ui_fields' : 'large_outline_folded_drafted',
            raw_bytes: rawBytes,
            total_nodes: totalNodes,
        },
    });
    for (const mode of ['none', 'tail', 'rangeOnly']) {
        const candidate = build(mode);
        const prettyCandidate = JSON.stringify(candidate, null, 2);
        if (byteSize(prettyCandidate) <= INLINE_BUDGET_BYTES) {
            return [{ type: 'text', text: prettyCandidate }];
        }
        const tightCandidate = JSON.stringify(candidate);
        if (byteSize(tightCandidate) <= INLINE_BUDGET_BYTES) {
            return [{ type: 'text', text: tightCandidate }];
        }
    }
    return finalizeCompact(build('rangeOnly'));
}
/**
 * `novel_context_preview`: Studio's `/api/context?include_agent_payload=true`
 * repeats the same ~25 KB assembled context across `markdown`, `agent_payload`,
 * `writer_messages`, `review_payload`, and `document_inventory` (276 KB total).
 * Keep ONE canonical copy (`agent_payload` or `markdown`) plus compression
 * budgets/manifest/excluded_documents/characters so the full context fits
 * inline with zero spill — and when `agent_payload` is a structured object,
 * compact long append-only fields by recent tail rather than slicing JSON in
 * half so active characters, dynamic states, recent relationships, and
 * foreshadowing always stay intact and machine-readable.
 */
function compactCompressionSummary(raw) {
    if (!isRecord(raw))
        return undefined;
    const out = {};
    for (const key of [
        'strategy',
        'applied',
        'level',
        'planned_level',
        'context_window_tokens',
        'budget_tokens',
        'target_tokens',
        'usage_ratio',
        'original_estimated_tokens',
        'final_estimated_tokens',
        'within_budget',
        'protected_items',
        'truncated_documents',
        'dropped_documents',
        'actions',
    ]) {
        if (raw[key] !== undefined)
            out[key] = raw[key];
    }
    return Object.keys(out).length > 0 ? out : undefined;
}
function compactAgentPayloadObject(raw, scale = 1) {
    const cap = (bytes) => Math.max(400, Math.floor(bytes * scale));
    const out = {};
    const truncatedFields = {};
    const copyHead = (key, maxBytes) => {
        const val = text(raw[key]);
        if (val === '')
            return;
        if (byteSize(val) <= maxBytes) {
            out[key] = val;
            return;
        }
        out[key] = headTailByBytes(val, Math.floor(maxBytes * 0.72), Math.floor(maxBytes * 0.28));
        truncatedFields[key] = { original_chars: val.length, mode: 'head_tail' };
    };
    const copyTail = (key, maxBytes) => {
        const val = text(raw[key]);
        if (val === '')
            return;
        const res = tailTextByBytes(val, maxBytes);
        out[key] = res.text;
        if (res.truncated)
            truncatedFields[key] = { original_chars: res.originalChars, mode: 'tail' };
    };
    // Always preserve compact author controls, chapter requirements, and payoff IDs intact
    for (const key of [
        'target_words',
        'chapter_goals',
        'chapter_promise',
        'chapter_payoffs',
        'chapter_functions',
        'chapter_beats',
        'chapter_hooks',
        'emotion_arc',
        'dramatic_context',
        'scene_context',
    ]) {
        if (raw[key] !== undefined && raw[key] !== '' && !(Array.isArray(raw[key]) && raw[key].length === 0)) {
            out[key] = raw[key];
        }
    }
    copyHead('author_intent', cap(1_200));
    copyHead('creative_focus', cap(1_200));
    copyHead('historical_arc_summaries', cap(1_400));
    copyHead('current_arc_sections', cap(1_400));
    copyHead('outline', cap(2_200));
    // Preserve active character profiles (人物设定) as structured items
    if (Array.isArray(raw['active_characters']) && raw['active_characters'].length > 0) {
        const maxCharsPerCard = Math.max(220, Math.floor(480 * scale));
        out['active_characters'] = raw['active_characters'].slice(0, 12).map(item => {
            if (!isRecord(item))
                return item;
            const desc = text(item['description']);
            return {
                ...item,
                ...(desc !== '' ? { description: clipText(desc, maxCharsPerCard) } : {}),
            };
        });
    }
    // Preserve planted/pending foreshadowing (埋的伏笔), inline character states,
    // focused scene relationship subgraph, cast voice anchors, and anti-repetition guard.
    copyHead('foreshadowing_summary', cap(2_200));
    if (raw['foreshadowing'] !== undefined && out['foreshadowing_summary'] === undefined) {
        out['foreshadowing'] = raw['foreshadowing'];
    }
    copyHead('character_states', cap(2_000));
    copyHead('scene_relationships', cap(1_200));
    copyHead('character_voice_anchors', cap(800));
    copyHead('anti_repetition_guard', cap(600));
    // Keep most recent chapters' tail for relationships (近几章人物关系), truth state, prose & memory
    copyTail('relationships', cap(2_200));
    copyTail('current_state', cap(1_800));
    copyTail('ledger', cap(1_400));
    copyTail('recent_chapters', cap(2_400));
    copyTail('chapter_summaries', cap(1_800));
    copyHead('semantic_references', cap(1_400));
    copyHead('style_profile', cap(1_400));
    copyHead('external_context', cap(1_600));
    if (Object.keys(truncatedFields).length > 0) {
        out['_truncated_fields'] = truncatedFields;
    }
    return out;
}
export function renderContextPreviewCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= INLINE_BUDGET_BYTES) {
        return [{ type: 'text', text: pretty }];
    }
    const rawBytes = byteSize(pretty);
    const manifestRaw = isRecord(value['manifest']) ? value['manifest'] : null;
    const compactManifest = manifestRaw === null ? undefined : {
        ...(manifestRaw['strategy'] !== undefined ? { strategy: manifestRaw['strategy'] } : {}),
        ...(manifestRaw['packet_revision'] !== undefined ? { packet_revision: manifestRaw['packet_revision'] } : {}),
        ...(manifestRaw['estimated_tokens'] !== undefined ? { estimated_tokens: manifestRaw['estimated_tokens'] } : {}),
        ...(manifestRaw['request_budget'] !== undefined ? { request_budget: manifestRaw['request_budget'] } : {}),
        ...(manifestRaw['budget'] !== undefined ? { budget: manifestRaw['budget'] } : {}),
        ...(compactCompressionSummary(manifestRaw['compression']) !== undefined
            ? { compression: compactCompressionSummary(manifestRaw['compression']) }
            : {}),
        ...(compactCompressionSummary(manifestRaw['generation_budget']) !== undefined
            ? { generation_budget: compactCompressionSummary(manifestRaw['generation_budget']) }
            : {}),
        ...(manifestRaw['freshness'] !== undefined ? { freshness: manifestRaw['freshness'] } : {}),
        items: Array.isArray(manifestRaw['items'])
            ? manifestRaw['items'].map(it => {
                if (!isRecord(it))
                    return it;
                return {
                    section: it['section'],
                    ...(it['level'] !== undefined ? { level: it['level'] } : {}),
                    tokens: it['estimated_tokens'] ?? it['tokens'],
                    characters: it['characters'] ?? it['chars'],
                    ...(it['status'] !== undefined ? { status: it['status'] } : {}),
                    ...(text(it['compression_reason']) !== '' ? { compression_reason: it['compression_reason'] } : {}),
                    protected: it['protected'],
                    sources: Array.isArray(it['sources'])
                        ? it['sources'].map(s => isRecord(s) ? (s['path'] ?? s['id'] ?? s['title']) : s)
                        : undefined,
                };
            })
            : undefined,
    };
    const charsRaw = Array.isArray(value['characters']) ? value['characters'] : [];
    const compactChars = charsRaw.slice(0, 24).map(c => isRecord(c)
        ? { id: c['id'], name: c['name'], tier: c['tier'], summary: clipText(text(c['summary']), 100) }
        : c);
    const hasAgentPayload = value['agent_payload'] !== undefined && value['agent_payload'] !== null;
    const primaryPayloadRaw = hasAgentPayload ? value['agent_payload'] : value['markdown'];
    const omittedFields = [];
    for (const dup of ['writer_messages', 'review_payload', 'document_inventory', 'packet', ...(hasAgentPayload ? ['markdown'] : [])]) {
        if (value[dup] !== undefined)
            omittedFields.push(dup);
    }
    const docInventoryRaw = Array.isArray(value['document_inventory']) ? value['document_inventory'] : null;
    const documentInventorySummary = docInventoryRaw === null ? undefined : {
        total: docInventoryRaw.length,
        in_writer_messages: docInventoryRaw.filter(row => isRecord(row) && row['fully_in_writer_messages'] === true).length,
        partial_or_omitted: docInventoryRaw
            .filter(row => isRecord(row) && row['fully_in_writer_messages'] !== true)
            .slice(0, 12)
            .map(row => isRecord(row) ? `${text(row['section'])}:${text(row['document'])}` : String(row)),
    };
    const buildEnvelope = (primaryPayload) => ({
        chapter_id: value['chapter_id'],
        target_words: value['target_words'],
        target_words_source: value['target_words_source'],
        minimum_words: value['minimum_words'],
        maximum_words: value['maximum_words'],
        payload_scope: value['payload_scope'],
        ...(compactManifest !== undefined ? { manifest: compactManifest } : {}),
        ...(documentInventorySummary !== undefined ? { document_inventory_summary: documentInventorySummary } : {}),
        ...(value['semantic_retrieval'] !== undefined ? { semantic_retrieval: value['semantic_retrieval'] } : {}),
        ...(value['excluded_documents'] !== undefined ? { excluded_documents: value['excluded_documents'] } : {}),
        ...(!hasAgentPayload && text(value['character_states']) !== ''
            ? { character_states: tailTextByBytes(text(value['character_states']), 2_400).text }
            : {}),
        characters: compactChars,
        ...(hasAgentPayload ? { agent_payload: primaryPayload } : { markdown: primaryPayload }),
        _compacted: {
            reason: 'deduplicated_context_preview',
            raw_bytes: rawBytes,
            omitted_duplicate_fields: omittedFields,
        },
    });
    if (isRecord(primaryPayloadRaw)) {
        for (const scale of [1, 0.72, 0.5, 0.35]) {
            const candidate = buildEnvelope(byteSize(JSON.stringify(primaryPayloadRaw)) <= 18_000
                ? primaryPayloadRaw
                : compactAgentPayloadObject(primaryPayloadRaw, scale));
            const prettyCandidate = JSON.stringify(candidate, null, 2);
            if (byteSize(prettyCandidate) <= INLINE_BUDGET_BYTES) {
                return [{ type: 'text', text: prettyCandidate }];
            }
            const tightCandidate = JSON.stringify(candidate);
            if (byteSize(tightCandidate) <= INLINE_BUDGET_BYTES || scale === 0.35) {
                return [{ type: 'text', text: tightCandidate }];
            }
        }
    }
    const primaryText = typeof primaryPayloadRaw === 'string'
        ? primaryPayloadRaw
        : primaryPayloadRaw === undefined ? '' : JSON.stringify(primaryPayloadRaw);
    const primaryPayload = byteSize(primaryText) <= 18_000
        ? primaryPayloadRaw
        : headTailByBytes(primaryText, 12_000, 5_500);
    const compact = buildEnvelope(primaryPayload);
    const out = JSON.stringify(compact, null, 2);
    return [{ type: 'text', text: byteSize(out) > INLINE_BUDGET_BYTES ? JSON.stringify(compact) : out }];
}
/**
 * `novel_reading_order`: Strip redundant hashes/metadata per chapter at 100+
 * chapters, and fold middle chapters if a multi-hundred-chapter book still
 * exceeds the inline threshold.
 */
export function renderReadingOrderCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= INLINE_BUDGET_BYTES) {
        return [{ type: 'text', text: pretty }];
    }
    const rawBytes = byteSize(pretty);
    const root = isRecord(value['data']) ? value['data'] : value;
    const docs = Array.isArray(root['documents']) ? root['documents'] : [];
    const compactDoc = (raw) => {
        const d = isRecord(raw) ? raw : {};
        return {
            occurrence_id: d['occurrence_id'],
            document_id: d['document_id'],
            chapter_id: d['chapter_id'],
            volume_id: d['volume_id'],
            title: d['title'],
            path: d['path'],
            status: d['status'],
            ...(typeof d['writing_units'] === 'number' ? { writing_units: d['writing_units'] } : {}),
        };
    };
    const volumes = Array.isArray(root['volumes'])
        ? root['volumes'].map(v => isRecord(v) ? { volume_id: v['volume_id'], title: v['title'] } : v)
        : root['volumes'];
    const build = (docList, omittedMiddle) => ({
        schema_version: root['schema_version'],
        novel_id: root['novel_id'],
        mode: root['mode'],
        revision: root['revision'],
        mutation_allowed: root['mutation_allowed'],
        volumes,
        total_documents: docs.length,
        ...(omittedMiddle > 0 ? { omitted_middle_documents: omittedMiddle } : {}),
        documents: docList,
        _compacted: {
            reason: omittedMiddle > 0 ? 'large_reading_order_windowed' : 'large_reading_order_compact_entries',
            raw_bytes: rawBytes,
            note: omittedMiddle > 0 ? 'Showing first 10 and last 40 documents. Use novel_reading_packet for any specific document_id.' : undefined,
        },
    });
    const allCompact = docs.map(compactDoc);
    let serialized = JSON.stringify(build(allCompact, 0));
    if (byteSize(serialized) > INLINE_BUDGET_BYTES && allCompact.length > 55) {
        const windowed = [...allCompact.slice(0, 10), ...allCompact.slice(-40)];
        serialized = JSON.stringify(build(windowed, allCompact.length - windowed.length));
    }
    return [{ type: 'text', text: serialized }];
}
/**
 * `novel_foreshadowing`: Strip the redundant full `continuity` and `workspace`
 * snapshots attached by Studio on create/update mutations (~72–380 KB at 100+
 * chapters), preserving `result`, `mutation_summary`, and foreshadowing totals.
 */
export function renderForeshadowingCompact(value) {
    if (isRecord(value) && 'result' in value && ('continuity' in value || 'workspace' in value)) {
        const { continuity, workspace: _workspace, ...rest } = value;
        const cont = isRecord(continuity) ? continuity : {};
        const fs = isRecord(cont['foreshadowing']) ? cont['foreshadowing'] : null;
        const compact = {
            ...rest,
            ...(fs !== null && typeof fs['total'] === 'number' ? { pending_foreshadowing_total: fs['total'] } : {}),
            ...(cont['foreshadowing_validation'] !== undefined ? { foreshadowing_validation: cont['foreshadowing_validation'] } : {}),
        };
        return renderBlocks(compact);
    }
    return renderBlocks(value);
}
/**
 * `novel_outline_audit`: At 100+ chapters the per-chapter rows approach DSH's
 * ~45 KB spill threshold; keep totals, functions, foreshadowing debt, drift,
 * and available_groups intact while compacting chapter rows and windowing
 * older chapters when > 60 chapters exceed the inline budget.
 */
export function renderOutlineAuditCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= INLINE_BUDGET_BYTES) {
        return [{ type: 'text', text: pretty }];
    }
    const rawBytes = byteSize(pretty);
    const root = isRecord(value['data']) ? value['data'] : value;
    const chapters = Array.isArray(root['chapters']) ? root['chapters'] : [];
    const compactRow = (raw) => {
        const row = isRecord(raw) ? raw : {};
        const out = { chapter_id: row['chapter_id'] };
        if (text(row['promise']) !== '')
            out['promise'] = clipText(text(row['promise']), 80);
        if (typeof row['word_budget'] === 'number')
            out['word_budget'] = row['word_budget'];
        if (typeof row['actual_words'] === 'number')
            out['actual_words'] = row['actual_words'];
        if (Array.isArray(row['function']) && row['function'].length > 0)
            out['function'] = row['function'];
        if (Array.isArray(row['payoff_of']) && row['payoff_of'].length > 0)
            out['payoff_of'] = row['payoff_of'];
        if (text(row['manuscript_status']) !== '')
            out['manuscript_status'] = row['manuscript_status'];
        return out;
    };
    const build = (rows, omittedEarly) => ({
        ...root,
        total_chapters: chapters.length,
        ...(omittedEarly > 0 ? { omitted_early_chapters: omittedEarly } : {}),
        chapters: rows,
        _compacted: {
            reason: omittedEarly > 0 ? 'large_outline_audit_windowed' : 'large_outline_audit_compact_rows',
            raw_bytes: rawBytes,
        },
    });
    const allCompact = chapters.map(compactRow);
    let serialized = JSON.stringify(build(allCompact, 0));
    if (byteSize(serialized) > INLINE_BUDGET_BYTES && allCompact.length > 50) {
        const tail = allCompact.slice(-45);
        serialized = JSON.stringify(build(tail, allCompact.length - tail.length));
    }
    return [{ type: 'text', text: serialized }];
}
/**
 * `novel_continuity`: Keep all foreshadowing, validation, workflows, and graph
 * summaries intact, and bound the 3 `truth` markdown logs to their most recent
 * tail so a 500k–2M word novel never overflows the inline tool budget.
 */
export function renderContinuityCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= INLINE_BUDGET_BYTES) {
        return [{ type: 'text', text: pretty }];
    }
    const rawBytes = byteSize(pretty);
    const truthRaw = isRecord(value['truth']) ? value['truth'] : null;
    const truthMeta = {};
    const truthCompact = truthRaw === null ? undefined : {};
    if (truthRaw !== null && truthCompact !== undefined) {
        for (const key of ['current_state', 'ledger', 'relationships']) {
            const val = text(truthRaw[key]);
            const clipped = tailTextByBytes(val, 4_600);
            truthCompact[key] = clipped.text;
            if (clipped.truncated)
                truthMeta[key] = { original_chars: clipped.originalChars, kept_tail_bytes: 4_600 };
        }
    }
    const pulseRaw = isRecord(value['story_pulse']) ? value['story_pulse'] : null;
    let pulseCompact;
    if (pulseRaw !== null) {
        const rhythm = isRecord(pulseRaw['recent_rhythm']) ? pulseRaw['recent_rhythm'] : null;
        const antiRep = isRecord(pulseRaw['anti_repetition']) ? pulseRaw['anti_repetition'] : null;
        pulseCompact = {
            schema_version: pulseRaw['schema_version'],
            latest_chapter: pulseRaw['latest_chapter'],
            next_chapter: pulseRaw['next_chapter'],
            total_chapters: pulseRaw['total_chapters'],
            ...(rhythm !== null ? {
                recent_rhythm: {
                    avg_words: rhythm['avg_words'],
                    avg_dialogue_ratio: rhythm['avg_dialogue_ratio'],
                    chapters: Array.isArray(rhythm['chapters'])
                        ? rhythm['chapters'].slice(-10).map(ch => isRecord(ch) ? {
                            chapter_id: ch['chapter_id'],
                            writing_units: ch['writing_units'],
                            dialogue_ratio: ch['dialogue_ratio'],
                            avg_sentence_len: ch['avg_sentence_len'],
                        } : ch)
                        : [],
                },
            } : {}),
            ...(antiRep !== null ? {
                anti_repetition: {
                    repeated_phrases: Array.isArray(antiRep['repeated_phrases']) ? antiRep['repeated_phrases'].slice(0, 8) : [],
                    opening_warnings: Array.isArray(antiRep['opening_warnings']) ? antiRep['opening_warnings'].slice(0, 3) : [],
                    rhythm_warnings: Array.isArray(antiRep['rhythm_warnings']) ? antiRep['rhythm_warnings'].slice(0, 2) : [],
                },
            } : {}),
            ...(pulseRaw['cast_radar'] !== undefined ? { cast_radar: pulseRaw['cast_radar'] } : {}),
            ...(pulseRaw['foreshadowing_health'] !== undefined ? { foreshadowing_health: pulseRaw['foreshadowing_health'] } : {}),
            ...(pulseRaw['compression_health'] !== undefined ? { compression_health: pulseRaw['compression_health'] } : {}),
        };
    }
    const workflows = Array.isArray(value['workflows']) ? value['workflows'].slice(-15) : value['workflows'];
    const compact = {
        ...value,
        ...(truthCompact !== undefined ? { truth: truthCompact } : {}),
        ...(pulseCompact !== undefined ? { story_pulse: pulseCompact } : {}),
        workflows,
        _compacted: {
            reason: 'large_continuity_truth_tail',
            raw_bytes: rawBytes,
            ...(Object.keys(truthMeta).length > 0 ? { truth_truncated: truthMeta } : {}),
        },
    };
    return finalizeCompact(compact);
}
/**
 * `novel_review_chapter`: Strip the redundant `workspace` snapshot AND compact
 * verbose `dog_review`/`dog_delivery` graph mirrors so `ReviewCard` and the
 * model receive every review verdict, score, coverage, and issue cleanly inline.
 */
export function renderReviewCompact(value) {
    if (!isRecord(value))
        return renderBlocks(value);
    const base = 'result' in value && 'workspace' in value
        ? Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'workspace'))
        : { ...value };
    const pretty = JSON.stringify(base, null, 2);
    if (byteSize(pretty) <= INLINE_BUDGET_BYTES) {
        return [{ type: 'text', text: pretty }];
    }
    const compactDog = (raw) => {
        if (!isRecord(raw))
            return raw;
        const out = {};
        for (const k of ['status', 'artifact_path', 'path', 'summary', 'error', 'quality_score', 'coverage', 'gate_status', 'delivery_status', 'passed', 'threshold']) {
            if (raw[k] !== undefined)
                out[k] = raw[k];
        }
        if (isRecord(raw['manifest'])) {
            const m = raw['manifest'];
            out['manifest'] = {
                qualityScore: m['qualityScore'],
                coverage: m['coverage'],
                gateStatus: m['gateStatus'],
                deliveryStatus: m['deliveryStatus'],
                stale: m['stale'],
            };
        }
        if (isRecord(raw['graph']) && isRecord(raw['graph']['nodes'])) {
            out['node_count'] = Object.keys(raw['graph']['nodes']).length;
        }
        return Object.keys(out).length > 0 ? out : raw;
    };
    if (base['dog_review'] !== undefined)
        base['dog_review'] = compactDog(base['dog_review']);
    if (base['dog_delivery'] !== undefined)
        base['dog_delivery'] = compactDog(base['dog_delivery']);
    // If result.review_v2 still carries 37 full criterion records pushing over budget,
    // keep all top-level ReviewCard/verdict fields and compact passed check details.
    if (byteSize(JSON.stringify(base, null, 2)) > INLINE_BUDGET_BYTES && isRecord(base['result'])) {
        const result = { ...base['result'] };
        if (isRecord(result['review_v2'])) {
            const v2 = { ...result['review_v2'] };
            for (const heavyKey of ['checks', 'legacy_checks', 'criteria', 'raw_domains', 'trace']) {
                if (Array.isArray(v2[heavyKey]) && v2[heavyKey].length > 10) {
                    v2[`${heavyKey}_count`] = v2[heavyKey].length;
                    delete v2[heavyKey];
                }
            }
            if (Array.isArray(v2['domains'])) {
                v2['domains'] = v2['domains'].map(d => {
                    if (!isRecord(d))
                        return d;
                    return {
                        id: d['id'],
                        name: d['name'],
                        status: d['status'],
                        verdict: d['verdict'],
                        score: d['score'] ?? d['earned'],
                        coverage: d['coverage'],
                        issue_count: Array.isArray(d['issues']) ? d['issues'].length : d['issue_count'],
                    };
                });
            }
            result['review_v2'] = v2;
        }
        base['result'] = result;
    }
    const out = JSON.stringify(base, null, 2);
    return [{ type: 'text', text: byteSize(out) > INLINE_BUDGET_BYTES ? JSON.stringify(base) : out }];
}
/**
 * Strip redundant Studio mirror blobs (`workspace`, `continuity`) when a
 * response carries sibling primary fields (mutation results, documents, tasks,
 * profiles, imports, etc.) so 200+ chapter novels never dump a 500 KB–2 MB
 * workspace snapshot into a single tool reply.
 */
function stripRedundantMirrors(value) {
    const keys = Object.keys(value);
    const stripped = [];
    let out = value;
    const hasPrimarySibling = keys.some(k => k !== 'workspace' && k !== 'continuity' && k !== 'ok' && k !== 'request_id');
    if (hasPrimarySibling && 'workspace' in out && isRecord(out['workspace'])) {
        const { workspace: _ws, ...rest } = out;
        out = rest;
        stripped.push('workspace');
    }
    if ('result' in out && 'continuity' in out && isRecord(out['continuity'])) {
        const { continuity: _cont, ...rest } = out;
        out = rest;
        stripped.push('continuity');
    }
    return { cleaned: out, stripped };
}
function finalizeCompact(value, budget = INLINE_BUDGET_BYTES) {
    const pretty = JSON.stringify(value, null, 2);
    if (byteSize(pretty) <= budget)
        return [{ type: 'text', text: pretty }];
    const tight = JSON.stringify(value);
    if (byteSize(tight) <= budget)
        return [{ type: 'text', text: tight }];
    return renderBoundedJson(value, budget);
}
/**
 * `novel_doc`: Strip redundant `workspace` mirror on `create`, and bound huge
 * document bodies (`src/outline.md` at 200+ chapters, giant chapters, or
 * rolling continuity logs under `data/world/`) to <= 28 KB UTF-8 while always
 * preserving `path`, `version`, `revision`, `document_id`, and `writing_units`.
 */
export function renderDocCompact(value) {
    if (!isRecord(value))
        return renderBoundedJson(value);
    const { cleaned } = stripRedundantMirrors(value);
    const pretty = JSON.stringify(cleaned, null, 2);
    if (byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(cleaned['data']) ? cleaned['data'] : cleaned;
    const doc = isRecord(root['document']) ? root['document'] : root;
    const content = text(doc['content']);
    const docPath = text(doc['path']);
    if (content !== '' && byteSize(content) > 20_000) {
        const isRollingLog = docPath.startsWith('data/world/');
        const boundedContent = isRollingLog
            ? tailTextByBytes(content, 20_000).text
            : headTailByBytes(content, 13_000, 7_000);
        const nextDoc = {
            ...doc,
            content: boundedContent,
            _compacted: {
                reason: isRollingLog ? 'large_rolling_document_tail' : 'large_document_head_tail',
                raw_bytes: rawBytes,
                original_chars: content.length,
                note: 'Content clipped to stay within inline tool budget. Use novel_search or novel_outline_read for targeted lookups.',
            },
        };
        return finalizeCompact(isRecord(root['document']) ? { ...cleaned, document: nextDoc } : nextDoc);
    }
    return renderBoundedJson(cleaned);
}
/**
 * `novel_reading_packet`: A multi-chapter packet (e.g. 10–20 chapters) easily
 * reaches 200–400 KB on long novels. Preserve every document's identity,
 * revision, status, and navigation pointers; give the anchor chapter generous
 * prose budget and split remaining budget across neighbors (tail for preceding,
 * head for following).
 */
export function renderReadingPacketCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(value['data']) ? value['data'] : value;
    const docs = Array.isArray(root['documents']) ? root['documents'] : [];
    const anchorId = text(root['anchor_occurrence_id']);
    const anchorIdx = Math.max(0, docs.findIndex(d => isRecord(d) && text(d['occurrence_id']) === anchorId));
    const totalDocs = docs.length;
    const anchorBudget = totalDocs <= 1 ? 22_000 : 12_000;
    const neighborCount = Math.max(1, totalDocs - 1);
    const perNeighbor = Math.max(600, Math.floor(11_000 / neighborCount));
    const compactDocs = docs.map((raw, idx) => {
        const d = isRecord(raw) ? raw : {};
        const content = text(d['content']);
        let nextContent = content;
        let clipped = false;
        if (content !== '') {
            if (idx === anchorIdx) {
                if (byteSize(content) > anchorBudget) {
                    nextContent = headTailByBytes(content, Math.floor(anchorBudget * 0.65), Math.floor(anchorBudget * 0.35));
                    clipped = true;
                }
            }
            else if (byteSize(content) > perNeighbor) {
                nextContent = idx < anchorIdx
                    ? tailTextByBytes(content, perNeighbor).text
                    : headTailByBytes(content, perNeighbor, 0);
                clipped = true;
            }
        }
        return {
            occurrence_id: d['occurrence_id'],
            document_id: d['document_id'],
            chapter_id: d['chapter_id'],
            title: d['title'],
            path: d['path'],
            revision: d['revision'],
            status: d['status'],
            writing_units: d['writing_units'],
            previous_occurrence_id: d['previous_occurrence_id'],
            next_occurrence_id: d['next_occurrence_id'],
            ...(clipped ? { content_original_chars: content.length } : {}),
            content: nextContent,
        };
    });
    return finalizeCompact({
        schema_version: root['schema_version'],
        novel_id: root['novel_id'],
        revision: root['revision'],
        anchor_occurrence_id: root['anchor_occurrence_id'],
        has_previous: root['has_previous'],
        has_next: root['has_next'],
        total_documents: totalDocs,
        documents: compactDocs,
        _compacted: {
            reason: 'large_reading_packet_bounded',
            raw_bytes: rawBytes,
            note: 'Anchor chapter kept primary; neighbors clipped to fit inline tool budget.',
        },
    });
}
/**
 * `novel_manuscript_acceptance`: At 200+ chapters the per-chapter acceptance
 * table exceeds 100 KB. Keep summary counts, missing/stale/conflict lists, and
 * compact chapter rows (prioritizing non-current/stale rows + most recent 30).
 */
export function renderManuscriptAcceptanceCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(value['data']) ? value['data'] : value;
    const listKey = Array.isArray(root['chapters']) ? 'chapters' : Array.isArray(root['items']) ? 'items' : '';
    if (listKey === '')
        return renderBoundedJson(value);
    const rawRows = root[listKey];
    const compactRow = (raw) => {
        const r = isRecord(raw) ? raw : {};
        const out = {};
        for (const k of ['chapter_id', 'title', 'status', 'freshness_status', 'accepted', 'stale', 'missing', 'writing_units', 'revision', 'error']) {
            if (r[k] !== undefined && r[k] !== '' && r[k] !== null)
                out[k] = r[k];
        }
        return out;
    };
    const allCompact = rawRows.map(compactRow);
    const build = (rows, omitted) => ({
        ...root,
        total_chapters: rawRows.length,
        ...(omitted > 0 ? { omitted_healthy_chapters: omitted } : {}),
        [listKey]: rows,
        _compacted: { reason: 'large_acceptance_table', raw_bytes: rawBytes },
    });
    const full = build(allCompact, 0);
    if (byteSize(JSON.stringify(full)) <= INLINE_BUDGET_BYTES)
        return finalizeCompact(full);
    const abnormal = allCompact.filter(r => r['stale'] === true || r['missing'] === true || r['accepted'] === false || (text(r['status']) !== '' && !['current', 'accepted', 'ready', 'healthy'].includes(text(r['status']))));
    const abnormalIds = new Set(abnormal.map(r => text(r['chapter_id'])));
    const recent = allCompact.filter(r => !abnormalIds.has(text(r['chapter_id']))).slice(-25);
    const kept = [...abnormal.slice(0, 40), ...recent];
    return finalizeCompact(build(kept, Math.max(0, allCompact.length - kept.length)));
}
/**
 * `novel_manuscript_import_action`: Importing 200+ chapters attaches full
 * chapter prose inside `preview.chapters` (1–3 MB!). Strip prose bodies down
 * to concise excerpts while keeping `operation`, `preview.revision`, counts,
 * stage statuses, and windowed chapter headers so confirm/run stays inline.
 */
export function renderManuscriptImportCompact(value) {
    if (!isRecord(value))
        return renderBoundedJson(value);
    const { cleaned } = stripRedundantMirrors(value);
    const pretty = JSON.stringify(cleaned, null, 2);
    if (byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(cleaned['data']) ? cleaned['data'] : cleaned;
    const next = { ...root };
    if (isRecord(next['operation'])) {
        const op = { ...next['operation'] };
        if (Array.isArray(op['published_chapters']) && op['published_chapters'].length > 40) {
            const pubs = op['published_chapters'];
            op['published_chapters_total'] = pubs.length;
            op['published_chapters'] = [...pubs.slice(0, 10), ...pubs.slice(-20)];
        }
        next['operation'] = op;
    }
    if (isRecord(next['preview'])) {
        const prev = { ...next['preview'] };
        if (Array.isArray(prev['chapters'])) {
            const chs = prev['chapters'];
            const compactCh = (raw) => {
                const c = isRecord(raw) ? raw : {};
                return {
                    order: c['order'],
                    chapter_id: c['chapter_id'],
                    title: c['title'],
                    writing_units: c['writing_units'],
                    excerpt: clipText(text(c['content']).replace(/\s+/g, ' '), 80),
                };
            };
            const mapped = chs.map(compactCh);
            prev['total_chapters'] = chs.length;
            prev['chapters'] = mapped.length > 50 ? [...mapped.slice(0, 15), ...mapped.slice(-25)] : mapped;
            if (mapped.length > 50)
                prev['omitted_middle_chapters'] = mapped.length - 40;
        }
        next['preview'] = prev;
    }
    next['_compacted'] = {
        reason: 'large_manuscript_import_preview',
        raw_bytes: rawBytes,
        note: 'Preview chapter full prose omitted from inline tool view; revision and structure remain intact for confirm/run.',
    };
    return finalizeCompact(next);
}
/**
 * `novel_search`: Keep every hit's path/line/revision/score/retrieval metadata
 * intact even at `limit=50`, bounding verbose `excerpt`/`snippet` blocks.
 */
export function renderSearchCompact(value) {
    const pretty = JSON.stringify(value, null, 2);
    if (!isRecord(value) || byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(value['data']) ? value['data'] : value;
    const results = Array.isArray(root['results']) ? root['results'] : [];
    const buildHits = (snippetChars, excerptChars) => results.map(raw => {
        const r = isRecord(raw) ? raw : {};
        return {
            document_id: r['document_id'],
            revision: r['revision'],
            path: r['path'],
            title: r['title'],
            line: r['line'],
            heading: r['heading'],
            scope: r['scope'],
            score: r['score'],
            retrieval: r['retrieval'],
            snippet: clipText(text(r['snippet']), snippetChars),
            ...(excerptChars > 0 && text(r['excerpt']) !== '' ? { excerpt: clipText(text(r['excerpt']), excerptChars) } : {}),
        };
    });
    for (const [sCap, eCap] of [[160, 220], [100, 0], [56, 0]]) {
        const candidate = {
            ...root,
            results: buildHits(sCap, eCap),
            _compacted: { reason: 'large_search_results', raw_bytes: rawBytes },
        };
        const tight = JSON.stringify(candidate);
        if (byteSize(tight) <= INLINE_BUDGET_BYTES) {
            const prettyCandidate = JSON.stringify(candidate, null, 2);
            return [{ type: 'text', text: byteSize(prettyCandidate) <= INLINE_BUDGET_BYTES ? prettyCandidate : tight }];
        }
    }
    return finalizeCompact({
        ...root,
        results: buildHits(40, 0),
        _compacted: { reason: 'large_search_results', raw_bytes: rawBytes },
    });
}
/**
 * `novel_task`: Compact both `list` (up to 100 tasks) and `get` (completed
 * write/review/import/benchmark tasks with huge nested payloads).
 */
export function renderTaskCompact(value) {
    if (!isRecord(value))
        return renderBoundedJson(value);
    const { cleaned } = stripRedundantMirrors(value);
    const pretty = JSON.stringify(cleaned, null, 2);
    if (byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(cleaned['data']) ? cleaned['data'] : cleaned;
    const compactOneTask = (raw, detailed) => {
        const t = isRecord(raw) ? raw : {};
        const out = {};
        for (const k of ['task_id', 'novel_id', 'type', 'status', 'phase', 'phase_index', 'progress', 'chapter_id', 'error', 'retryable', 'attempt', 'created_at', 'updated_at', 'completed_at', 'result_ref']) {
            if (t[k] !== undefined)
                out[k] = t[k];
        }
        if (isRecord(t['result'])) {
            const res = { ...t['result'] };
            delete res['workspace'];
            delete res['operation_trace'];
            if (!detailed) {
                const slim = {};
                for (const k of ['ok', 'chapter_id', 'path', 'word_count', 'writing_units', 'score', 'passed', 'issues', 'summary', 'run_id', 'import_id', 'status']) {
                    if (res[k] !== undefined)
                        slim[k] = res[k];
                }
                out['result'] = slim;
            }
            else {
                if (typeof res['content'] === 'string' && byteSize(res['content']) > 8_000) {
                    res['content_original_chars'] = res['content'].length;
                    res['content'] = headTailByBytes(res['content'], 4_500, 2_500);
                }
                if (isRecord(res['review_v2'])) {
                    const v2 = { ...res['review_v2'] };
                    for (const heavy of ['checks', 'legacy_checks', 'criteria', 'raw_domains', 'trace']) {
                        if (Array.isArray(v2[heavy]) && v2[heavy].length > 10) {
                            v2[`${heavy}_count`] = v2[heavy].length;
                            delete v2[heavy];
                        }
                    }
                    res['review_v2'] = v2;
                }
                if (Array.isArray(res['chapters']) && res['chapters'].length > 30) {
                    res['chapters_count'] = res['chapters'].length;
                    res['chapters'] = [...res['chapters'].slice(0, 8), ...res['chapters'].slice(-15)];
                }
                out['result'] = res;
            }
        }
        return out;
    };
    if (Array.isArray(root['tasks'])) {
        const tasks = root['tasks'];
        const kept = tasks.slice(0, 35).map(item => compactOneTask(item, false));
        return finalizeCompact({
            ...root,
            total_tasks: tasks.length,
            tasks: kept,
            _compacted: { reason: 'large_task_list', raw_bytes: rawBytes },
        });
    }
    if (isRecord(root['task'])) {
        const next = {
            ...root,
            task: compactOneTask(root['task'], true),
            _compacted: { reason: 'large_task_detail', raw_bytes: rawBytes },
        };
        return finalizeCompact(next);
    }
    return finalizeCompact({ ...compactOneTask(root, true), _compacted: { reason: 'large_task_detail', raw_bytes: rawBytes } });
}
/**
 * `novel_model_benchmark`: Keep scoreboard, rankings, gate verdicts, timings,
 * and comparison summary intact while clipping raw multi-thousand-word
 * candidate drafts and verbose per-criterion traces.
 */
export function renderBenchmarkCompact(value) {
    if (!isRecord(value))
        return renderBoundedJson(value);
    const { cleaned } = stripRedundantMirrors(value);
    const pretty = JSON.stringify(cleaned, null, 2);
    if (byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(cleaned['data']) ? cleaned['data'] : cleaned;
    const compactCandidate = (raw) => {
        if (!isRecord(raw))
            return {};
        const out = {};
        for (const [k, v] of Object.entries(raw)) {
            if (['content', 'prose', 'draft', 'raw_output', 'output_text'].includes(k) && typeof v === 'string') {
                out[`${k}_chars`] = v.length;
                out[k] = clipText(v, 360);
            }
            else if (['checks', 'criteria', 'trace', 'messages', 'prompt'].includes(k)) {
                if (Array.isArray(v))
                    out[`${k}_count`] = v.length;
            }
            else {
                out[k] = v;
            }
        }
        return out;
    };
    const next = { ...root };
    for (const arrayKey of ['candidates', 'samples', 'runs', 'results']) {
        if (Array.isArray(next[arrayKey])) {
            next[arrayKey] = next[arrayKey].slice(0, 20).map(compactCandidate);
        }
    }
    next['_compacted'] = { reason: 'large_benchmark_payload', raw_bytes: rawBytes };
    return finalizeCompact(next);
}
/**
 * `novel_assets`: Strip redundant `workspace` mirror and compact large asset
 * inventories (50–200 characters/worlds) while keeping id/name/kind/tier/summary.
 */
export function renderAssetsCompact(value) {
    if (!isRecord(value))
        return renderBoundedJson(value);
    const { cleaned } = stripRedundantMirrors(value);
    const pretty = JSON.stringify(cleaned, null, 2);
    if (byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(cleaned['data']) ? cleaned['data'] : cleaned;
    const compactList = (items) => items.slice(0, 100).map(raw => {
        if (!isRecord(raw))
            return raw;
        return {
            id: raw['id'],
            kind: raw['kind'],
            name: raw['name'] ?? raw['title'],
            tier: raw['tier'],
            aliases: raw['aliases'],
            path: raw['path'],
            revision: raw['revision'],
            summary: clipText(text(raw['summary'] ?? raw['description']), 120),
        };
    });
    const next = { ...root };
    for (const key of ['assets', 'characters', 'worlds', 'items']) {
        if (Array.isArray(next[key])) {
            const list = next[key];
            next[`${key}_total`] = list.length;
            next[key] = compactList(list);
        }
    }
    next['_compacted'] = { reason: 'large_asset_inventory', raw_bytes: rawBytes };
    return finalizeCompact(next);
}
/**
 * `novel_scene_migration`, `novel_chapter_scenes`, `novel_scene`: Strip
 * redundant `workspace` and window 200+ chapter migration previews cleanly.
 */
export function renderSceneCompact(value) {
    if (!isRecord(value))
        return renderBoundedJson(value);
    const { cleaned } = stripRedundantMirrors(value);
    const pretty = JSON.stringify(cleaned, null, 2);
    if (byteSize(pretty) <= INLINE_BUDGET_BYTES)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const root = isRecord(cleaned['data']) ? cleaned['data'] : cleaned;
    const next = { ...root };
    for (const key of ['chapters', 'items', 'changes', 'scenes']) {
        if (Array.isArray(next[key]) && next[key].length > 45) {
            const list = next[key];
            next[`${key}_total`] = list.length;
            next[key] = [...list.slice(0, 15), ...list.slice(-25)];
            next[`omitted_middle_${key}`] = list.length - 40;
        }
    }
    next['_compacted'] = { reason: 'large_scene_payload', raw_bytes: rawBytes };
    return finalizeCompact(next);
}
/**
 * Universal spill-proof fallback renderer for all remaining `novel_*` tools.
 * 1. Strips redundant `workspace` / `continuity` mirror blobs on mutations.
 * 2. Returns pretty-printed JSON untouched whenever <= 28 KB UTF-8.
 * 3. Progressively bounds oversized string leaves and large arrays so NO tool
 *    out of all 56 can ever overflow DSH 0.4.0's inline spill threshold even
 *    on 1M–2M word novels.
 */
export function renderBoundedJson(value, budget = INLINE_BUDGET_BYTES) {
    const initial = isRecord(value) ? stripRedundantMirrors(value).cleaned : value;
    const pretty = JSON.stringify(initial, null, 2);
    if (byteSize(pretty) <= budget)
        return [{ type: 'text', text: pretty }];
    const rawBytes = byteSize(pretty);
    const compactTree = (node, strCap, arrCap, depth) => {
        if (typeof node === 'string') {
            if (byteSize(node) <= strCap)
                return node;
            return headTailByBytes(node, Math.floor(strCap * 0.65), Math.floor(strCap * 0.35));
        }
        if (node === null || typeof node !== 'object')
            return node;
        if (depth > 6)
            return '[nested object compacted]';
        if (Array.isArray(node)) {
            if (node.length <= arrCap) {
                return node.map(item => compactTree(item, strCap, arrCap, depth + 1));
            }
            const headCount = Math.max(2, Math.floor(arrCap * 0.35));
            const tailCount = Math.max(2, arrCap - headCount);
            return [
                ...node.slice(0, headCount).map(item => compactTree(item, strCap, arrCap, depth + 1)),
                { _omitted_items: node.length - headCount - tailCount, total_items: node.length },
                ...node.slice(-tailCount).map(item => compactTree(item, strCap, arrCap, depth + 1)),
            ];
        }
        const out = {};
        for (const [k, v] of Object.entries(node)) {
            if (k === 'workspace' && Object.keys(node).length > 1)
                continue;
            out[k] = compactTree(v, strCap, arrCap, depth + 1);
        }
        return out;
    };
    for (const [strCap, arrCap] of [[4_000, 40], [1_800, 20], [800, 12], [320, 6]]) {
        const candidate = compactTree(initial, strCap, arrCap, 0);
        const wrapped = isRecord(candidate)
            ? { ...candidate, _compacted: { reason: 'bounded_inline_json', raw_bytes: rawBytes } }
            : candidate;
        const prettyOut = JSON.stringify(wrapped, null, 2);
        if (byteSize(prettyOut) <= budget)
            return [{ type: 'text', text: prettyOut }];
        const tightOut = JSON.stringify(wrapped);
        if (byteSize(tightOut) <= budget)
            return [{ type: 'text', text: tightOut }];
    }
    const finalFallback = JSON.stringify({
        _compacted: { reason: 'bounded_inline_json_summary', raw_bytes: rawBytes },
        keys: isRecord(initial) ? Object.keys(initial) : undefined,
        preview: headTailByBytes(JSON.stringify(initial), Math.floor(budget * 0.5), Math.floor(budget * 0.3)),
    });
    return [{ type: 'text', text: finalFallback }];
}
