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
    const compactNode = (raw, foldOldDrafted) => {
        const node = isRecord(raw) ? raw : {};
        const out = {
            id: node['id'],
            kind: node['kind'],
            title: node['title'],
        };
        if (node['kind'] === 'chapter')
            out['status'] = node['status'];
        const summary = text(node['summary']).trim();
        if (summary !== '' && (!foldOldDrafted || node['status'] !== 'drafted')) {
            out['summary'] = clipText(summary, summaryCap);
        }
        const children = Array.isArray(node['children']) ? node['children'] : [];
        if (children.length > 0) {
            if (foldOldDrafted && children.every(c => isRecord(c) && c['kind'] === 'chapter' && c['status'] === 'drafted') && children.length > 8) {
                const first = isRecord(children[0]) ? children[0] : {};
                const last = isRecord(children[children.length - 1]) ? children[children.length - 1] : {};
                out['drafted_chapter_range'] = `${text(first['id'])}..${text(last['id'])} (${children.length} chapters)`;
                out['tail_chapters'] = children.slice(-3).map(c => compactNode(c, true));
            }
            else {
                out['children'] = children.map(c => compactNode(c, foldOldDrafted));
            }
        }
        return out;
    };
    const build = (foldOldDrafted) => ({
        path: value['path'],
        revision: value['revision'],
        drafted_chapters: value['drafted_chapters'],
        counts: value['counts'],
        recommendation: value['recommendation'],
        roots: roots.map(r => compactNode(r, foldOldDrafted)),
        _compacted: {
            reason: foldOldDrafted ? 'large_outline_folded_drafted' : 'large_outline_stripped_ui_fields',
            raw_bytes: rawBytes,
            total_nodes: totalNodes,
        },
    });
    let result = build(false);
    let serialized = JSON.stringify(result, null, 2);
    if (byteSize(serialized) > INLINE_BUDGET_BYTES) {
        serialized = JSON.stringify(result);
    }
    if (byteSize(serialized) > INLINE_BUDGET_BYTES) {
        result = build(true);
        serialized = JSON.stringify(result);
    }
    return [{ type: 'text', text: serialized }];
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
    // Preserve planted/pending foreshadowing (埋的伏笔) & inline character states (动态状态)
    copyHead('foreshadowing_summary', cap(2_200));
    if (raw['foreshadowing'] !== undefined && out['foreshadowing_summary'] === undefined) {
        out['foreshadowing'] = raw['foreshadowing'];
    }
    copyHead('character_states', cap(2_000));
    // Keep most recent chapters' tail for relationships (近几章人物关系), truth state, prose & memory
    copyTail('relationships', cap(2_200));
    copyTail('current_state', cap(1_800));
    copyTail('ledger', cap(1_400));
    copyTail('recent_chapters', cap(2_400));
    copyTail('chapter_summaries', cap(1_800));
    copyHead('semantic_references', cap(1_400));
    copyHead('style_profile', cap(1_400));
    copyHead('external_context', cap(1_000));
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
    const buildEnvelope = (primaryPayload) => ({
        chapter_id: value['chapter_id'],
        target_words: value['target_words'],
        target_words_source: value['target_words_source'],
        minimum_words: value['minimum_words'],
        maximum_words: value['maximum_words'],
        payload_scope: value['payload_scope'],
        ...(compactManifest !== undefined ? { manifest: compactManifest } : {}),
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
            const clipped = tailTextByBytes(val, 5_500);
            truthCompact[key] = clipped.text;
            if (clipped.truncated)
                truthMeta[key] = { original_chars: clipped.originalChars, kept_tail_bytes: 5_500 };
        }
    }
    const workflows = Array.isArray(value['workflows']) ? value['workflows'].slice(-15) : value['workflows'];
    const compact = {
        ...value,
        ...(truthCompact !== undefined ? { truth: truthCompact } : {}),
        workflows,
        _compacted: {
            reason: 'large_continuity_truth_tail',
            raw_bytes: rawBytes,
            ...(Object.keys(truthMeta).length > 0 ? { truth_truncated: truthMeta } : {}),
        },
    };
    const out = JSON.stringify(compact, null, 2);
    return [{ type: 'text', text: byteSize(out) > INLINE_BUDGET_BYTES ? JSON.stringify(compact) : out }];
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
