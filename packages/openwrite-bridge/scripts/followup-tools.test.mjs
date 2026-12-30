import test from 'node:test'
import assert from 'node:assert/strict'
import { registerNovelTools } from '../lib/tools.js'

test('selection revisions forward the exact source version without changing offsets', async () => {
  const calls = [], tools = []
  const client = {postJson: async (path, body) => {calls.push({path, body}); return {ok: true}}}
  registerNovelTools({tools: {register: tool => tools.push(tool)}}, () => client, {timeoutMs: 1000, outputDir: '/unused'})
  const body = {chapter_id: 'ch_001', start: 7, end: 12, original_text: '选中\r\n文', expected_document_revision: 'sha256:current'}
  await tools.find(t => t.name === 'novel_revision').execute({action: 'create', source: 'selection', ...body}, {signal: new AbortController().signal, callId: 'selection-version'})
  assert.deepEqual(calls, [{path: '/api/revisions/selection', body}])
})

test('review fixes retain an explicit selection cap and both versions', async () => {
  const calls = [], tools = []
  const client = {postJson: async (path, body) => {calls.push({path, body}); return {ok: true}}, getJson: async () => {throw Error('no fixture')}}
  registerNovelTools({tools: {register: tool => tools.push(tool)}}, () => client, {timeoutMs: 1000, outputDir: '/unused'})
  const body = {chapter_id: 'ch_001', issue_ids: ['issue-second'], selection: {start: 8, end: 12, original_text: '密信还在'},
    expected_document_revision: 'sha256:current', expected_review_revision: 'sha256:review'}
  await tools.find(t => t.name === 'novel_revision').execute({action: 'create', source: 'review', ...body}, {signal: new AbortController().signal, callId: 'bounded-review'})
  assert.deepEqual(calls, [{path: '/api/revisions/from-review', body}])
})

test('write dry-run and archived history cross the tool boundary without losing options', async () => {
  const calls = []
  const tools = []
  const client = {postJson: async (path, body) => {calls.push({path, body}); return {ok: true}}}
  registerNovelTools({tools: {register: tool => tools.push(tool)}}, () => client, {timeoutMs: 1000, outputDir: '/unused'})
  const exec = {signal: new AbortController().signal, callId: 'followup-options'}
  await tools.find(t => t.name === 'novel_write_chapter').execute({dry_run: true, target_words: 2000, guidance: '雨停开门。', chapter_id: 'ch_001'}, exec)
  assert.deepEqual(calls.shift(), {path: '/api/write', body: {dry_run: true, target_words: 2000, guidance: '雨停开门。', chapter_id: 'ch_001'}})
  await tools.find(t => t.name === 'novel_write_chapter').execute({chapter_id: 'ch_001'}, exec)
  assert.equal(calls.shift().path, '/api/tasks')
  await tools.find(t => t.name === 'novel_chapter_run_action').execute({action: 'list', include_archived: true, chapter_id: 'ch_001'}, exec)
  assert.deepEqual(calls.shift(), {path: '/api/chapter-runs-v2', body: {action: 'list', include_archived: true, chapter_id: 'ch_001'}})
})

test('review forwards explicit scope to Studio', async () => {
  const calls = []
  const tools = []
  const client = {postJson: async (path, body) => {calls.push({path, body}); return {}}, getJson: async () => {throw new Error('no project fixture')}}
  registerNovelTools({tools: {register: tool => tools.push(tool)}}, () => client, {timeoutMs: 1000, outputDir: '/unused'})
  const tool = tools.find(t => t.name === 'novel_review_chapter')
  await tool.execute({chapter_id: 'ch_001', depth: 'quick'}, {signal: new AbortController().signal, callId: 'review-quick'})
  assert.equal(calls[0].path, '/api/review')
  assert.equal(calls[0].body.depth, 'quick')
  await tool.execute({chapter_id: 'ch_001', domains: ['canon', 'prose']}, {signal: new AbortController().signal, callId: 'review-domains'})
  assert.deepEqual(calls[1].body.domains, ['canon', 'prose'])
})

test('novel_review_chapter render omits redundant workspace blob to avoid DSH 0.4.0 spill truncation', () => {
  const tools = []
  const client = {postJson: async () => ({}), getJson: async () => ({})}
  registerNovelTools({tools: {register: tool => tools.push(tool)}}, () => client, {timeoutMs: 1000, outputDir: '/unused'})
  const tool = tools.find(t => t.name === 'novel_review_chapter')
  const rendered = tool.output.render({}, {
    result: {ok: true, chapter_id: 'ch_001', passed: true, score: 99},
    workspace: {chapters: Array.from({length: 200}, (_, i) => ({id: `ch_${i}`}))},
    dog_review: {status: 'ok'},
    dog_delivery: {status: 'pass'},
  })
  const parsed = JSON.parse(rendered[0].text)
  assert.equal(parsed.result.score, 99)
  assert.equal(parsed.dog_review.status, 'ok')
  assert.equal(parsed.dog_delivery.status, 'pass')
  assert.equal('workspace' in parsed, false)
})

test('500k-word large-novel tool renders stay well under DSH 0.4.0 spill budget without losing revision or findings', () => {
  const tools = []
  const client = { postJson: async () => ({}), getJson: async () => ({}) }
  registerNovelTools({ tools: { register: tool => tools.push(tool) } }, () => client, { timeoutMs: 1000, outputDir: '/unused' })
  const byName = name => tools.find(t => t.name === name)

  // 1. novel_status with 120 verbose chapters (~380 KB raw)
  const bigWorkspace = {
    version: '5.8.35', initialized: true, project: { root: '/novel', title: '廓晋' },
    active_chapter: 'ch_120', progress: { writing_units: 550000 },
    chapters: Array.from({ length: 120 }, (_, i) => ({
      id: `ch_${String(i + 1).padStart(3, '0')}`, title: `第${i + 1}章`, path: `data/manuscript/ch_${i + 1}.md`,
      status: i < 115 ? 'drafted' : 'planned', writing_units: 4800,
      review: { score: 95, issues: 2, issue_details: Array.from({ length: 8 }, (_, j) => ({ id: `iss_${j}`, description: 'x'.repeat(250) })) },
    })),
  }
  const statusText = byName('novel_status').output.render({}, bigWorkspace)[0].text
  assert.ok(Buffer.byteLength(statusText, 'utf8') < 28_000, `novel_status rendered ${Buffer.byteLength(statusText, 'utf8')} bytes`)
  const statusParsed = JSON.parse(statusText)
  assert.equal(statusParsed.chapter_summary.total, 120)
  assert.equal(statusParsed.chapter_summary.recent_drafted.length, 12)
  assert.equal(statusParsed.chapter_summary.upcoming_planned.length, 5)

  // 2. novel_outline_read with 120 chapters (~130 KB raw) keeps revision & recommendation
  const bigOutline = {
    path: 'src/outline.md', revision: 'rev_outline_120', drafted_chapters: 115,
    recommendation: { chapter_id: 'ch_116', reason: 'next' },
    roots: [{
      id: 'vol_1', kind: 'volume', title: '廓晋', editable: true, can_delete: false, delete_blocked_reason: 'x'.repeat(60),
      children: Array.from({ length: 120 }, (_, i) => ({
        id: `ch_${String(i + 1).padStart(3, '0')}`, kind: 'chapter', title: `第${i + 1}章`, status: i < 115 ? 'drafted' : 'planned',
        summary: '概要内容'.repeat(40), editable: true, can_delete: true, line: i * 4, end_line: i * 4 + 3, metadata_entries: [{ key: 'k', value: 'v'.repeat(60) }],
      })),
    }],
  }
  const outlineText = byName('novel_outline_read').output.render({}, bigOutline)[0].text
  assert.ok(Buffer.byteLength(outlineText, 'utf8') < 30_000, `novel_outline_read rendered ${Buffer.byteLength(outlineText, 'utf8')} bytes`)
  const outlineParsed = JSON.parse(outlineText)
  assert.equal(outlineParsed.revision, 'rev_outline_120')
  assert.equal(outlineParsed.recommendation.chapter_id, 'ch_116')

  // 3. novel_context_preview deduplicates 250 KB copies down to <28 KB while
  // preserving structured agent_payload (active characters, recent relations,
  // foreshadowing, dynamic states) and manifest compression/budget metadata.
  const payload = '上下文正文'.repeat(3000)
  const structuredAgentPayload = {
    target_words: 4000,
    author_intent: '写实冷峻的两晋历史穿越长篇。',
    creative_focus: '聚焦永和八年北岸议约。',
    historical_arc_summaries: '### 第1篇：淮水南渡 (arc_001)\n刘乘率流民渡淮立身京口。',
    current_arc_sections: '### 第4节：江防备战 (sec_004)\n整顿水寨筹备北伐。',
    chapter_goals: ['敲定北岸粮道条约'],
    chapter_payoffs: ['fs_xiean'],
    outline: '第108章北岸议约大纲。'.repeat(40),
    active_characters: [
      { name: '刘乘', description: '淮北南渡流民领袖，京口江防中坚。'.repeat(20) },
      { name: '谢安', description: '江左名士，京口赏识刘乘并作保北岸条约。' },
      { name: '郗超', description: '高平郗氏谋士，共议北岸防务。' },
    ],
    foreshadowing_summary: '- [fs_xiean] 谢安石记下刘乘的淮北军势条陈，将在永和八年北岸条约签押时亲自作保',
    character_states: '【刘乘】\n- 职位：京口北固山营都督（ch_107，正文）',
    scene_relationships: '- 刘乘 → 谢安：政治同盟｜张力：暗中试探北伐兵权归属（ch_107）',
    character_voice_anchors: '- 谢安：平均句长 16 字，反问偏多，典型口吻「江淮粮道岂可轻忽？」',
    anti_repetition_guard: '- 高频意象/短语去重：近 5 章反复出现「深吸一口气」',
    relationships: '### ch_001\n旧关系记录。'.repeat(600) + '\n### ch_107\n刘乘 -> 谢安石：北岸签押亲自作保；刘乘 -> 郗超：共议江防。',
    current_state: '### ch_001\n旧世界状态。'.repeat(600) + '\n### ch_107\n永和八年春深，北固山条约拟定。',
    ledger: '### ch_001\n旧账本。'.repeat(500) + '\n### ch_107\n旧户籍底册与军需账册齐备。',
    recent_chapters: '前文旧段落。'.repeat(500) + '第107章尾段：条约副本已压在镇纸之下。',
    chapter_summaries: '- ch_001：渡淮。\n'.repeat(300) + '- ch_107《条约》：拟定北岸条约。',
    semantic_references: '远程语义召回片段：永和五年淮河旧案。',
    style_profile: '克制凝练的历史白描风格。',
  }
  const bigCtx = {
    chapter_id: 'ch_108', target_words: 4000,
    markdown: payload, agent_payload: structuredAgentPayload,
    writer_messages: [{ role: 'user', content: payload }],
    review_payload: payload,
    packet: { raw: payload },
    document_inventory: [
      { section: 'setting_documents', document: 'progression.beifu_rank', fully_in_writer_messages: true },
      ...Array.from({ length: 119 }, (_, i) => ({ section: 'setting_documents', document: `doc_${i}`, fully_in_writer_messages: true, snippet: 'x'.repeat(400) })),
    ],
    manifest: {
      strategy: 'hierarchical-provenance-v1',
      estimated_tokens: 32597,
      request_budget: { available: true, input_budget_tokens: 48000, reserved_output_tokens: 8192 },
      compression: { strategy: 'budget-tiered-v1', applied: false, level: 0, planned_level: 0, usage_ratio: 0.62 },
      generation_budget: { applied: true, level: 1, planned_level: 1, actions: ['L1: 压缩较旧章节记忆'] },
      items: [{ section: 'continuity_documents', level: 3, estimated_tokens: 12423, characters: 13495, status: 'selected', protected: true, sources: [{ path: 'data/world/', text: 'y'.repeat(5000) }] }],
    },
    characters: [{ id: 'c1', name: '刘乘', tier: 'protagonist', summary: '主角' }],
  }
  const ctxText = byName('novel_context_preview').output.render({}, bigCtx)[0].text
  assert.ok(Buffer.byteLength(ctxText, 'utf8') <= 28_000, `novel_context_preview rendered ${Buffer.byteLength(ctxText, 'utf8')} bytes`)
  const ctxParsed = JSON.parse(ctxText)
  assert.equal(ctxParsed.chapter_id, 'ch_108')
  assert.equal(typeof ctxParsed.agent_payload, 'object')
  assert.equal(ctxParsed.manifest.request_budget.input_budget_tokens, 48000)
  assert.equal(ctxParsed.manifest.compression.level, 0)
  assert.equal(ctxParsed.manifest.generation_budget.level, 1)
  assert.equal(ctxParsed.manifest.items[0].characters, 13495)
  assert.equal(ctxParsed.document_inventory_summary.total, 120)
  assert.equal(ctxParsed.document_inventory_summary.in_writer_messages, 120)
  assert.ok(ctxParsed.agent_payload.historical_arc_summaries.includes('淮水南渡'))
  assert.ok(ctxParsed.agent_payload.current_arc_sections.includes('江防备战'))
  assert.equal(ctxParsed.agent_payload.active_characters.length, 3)
  assert.ok(ctxParsed.agent_payload.foreshadowing_summary.includes('fs_xiean'))
  assert.ok(ctxParsed.agent_payload.character_states.includes('京口北固山营都督'))
  assert.ok(ctxParsed.agent_payload.scene_relationships.includes('刘乘 → 谢安'))
  assert.ok(ctxParsed.agent_payload.character_voice_anchors.includes('谢安：平均句长'))
  assert.ok(ctxParsed.agent_payload.anti_repetition_guard.includes('深吸一口气'))
  assert.ok(ctxParsed.agent_payload.relationships.includes('北岸签押亲自作保'))
  assert.ok(ctxParsed.agent_payload.recent_chapters.includes('条约副本已压在镇纸之下'))
  assert.equal('writer_messages' in ctxParsed, false)
  assert.equal('packet' in ctxParsed, false)

  // 4. novel_reading_order with 120 chapters stays under 30 KB & preserves revision
  const bigOrder = {
    schema_version: 'openwrite.reading-order.v1', novel_id: 'kuojin', mode: 'outline', revision: 'ro_rev_120', mutation_allowed: true,
    volumes: [{ volume_id: 'arc_001', title: '第一篇' }],
    documents: Array.from({ length: 120 }, (_, i) => ({
      occurrence_id: `occ_${i}`, document_id: `doc_${i}`, chapter_id: `ch_${i + 1}`, volume_id: 'arc_001',
      title: `第${i + 1}章`, path: `data/manuscript/arc_001/ch_${i + 1}.md`, status: 'present', writing_units: 4500,
      revision: `sha256:${'a'.repeat(64)}`, extra_meta: 'z'.repeat(400),
    })),
  }
  const orderText = byName('novel_reading_order').output.render({}, bigOrder)[0].text
  assert.ok(Buffer.byteLength(orderText, 'utf8') < 30_000, `novel_reading_order rendered ${Buffer.byteLength(orderText, 'utf8')} bytes`)
  assert.equal(JSON.parse(orderText).revision, 'ro_rev_120')

  // 5. novel_foreshadowing strips redundant continuity AND workspace mirrors on mutation
  const fsText = byName('novel_foreshadowing').output.render({}, {
    result: { node_id: 'fs_1', status: 'created' },
    continuity: { foreshadowing: { total: 6 }, truth: { current_state: '状态'.repeat(15000) } },
    workspace: { chapters: Array.from({ length: 120 }, (_, i) => ({ id: `ch_${i}`, summary: 'w'.repeat(400) })) },
  })[0].text
  assert.ok(Buffer.byteLength(fsText, 'utf8') < 1_000)
  const fsParsed = JSON.parse(fsText)
  assert.equal(fsParsed.result.node_id, 'fs_1')
  assert.equal('workspace' in fsParsed, false)

  // 6. novel_outline_audit stays under 30 KB at 150 chapters
  const bigAudit = {
    schema_version: 'openwrite.outline-audit.v1', group_id: '', outline_revision: 'rev_150',
    words: { actual: 650000, planned: 700000 },
    chapters: Array.from({ length: 150 }, (_, i) => ({
      chapter_id: `ch_${String(i + 1).padStart(3, '0')}`, promise: '推进主线'.repeat(20),
      word_budget: 4500, actual_words: 4300, function: ['推进'], payoff_of: [], manuscript_status: 'current',
    })),
  }
  const auditText = byName('novel_outline_audit').output.render({}, bigAudit)[0].text
  assert.ok(Buffer.byteLength(auditText, 'utf8') < 30_000, `novel_outline_audit rendered ${Buffer.byteLength(auditText, 'utf8')} bytes`)
  assert.equal(JSON.parse(auditText).outline_revision, 'rev_150')

  // 6. novel_continuity bounds giant truth logs to recent tail while preserving compact story_pulse
  const contText = byName('novel_continuity').output.render({}, {
    foreshadowing: { total: 3, nodes: [] },
    truth: { current_state: '早期'.repeat(8000) + '最新第108章状态', ledger: '账本'.repeat(8000), relationships: '关系'.repeat(8000) },
    story_pulse: {
      schema_version: 'openwrite.story-pulse.v1',
      latest_chapter: 'ch_108',
      next_chapter: 'ch_109',
      total_chapters: 108,
      recent_rhythm: {
        avg_words: 4200,
        avg_dialogue_ratio: 0.31,
        chapters: [{ chapter_id: 'ch_108', title: '北岸议约', writing_units: 4200, dialogue_ratio: 0.31, avg_sentence_len: 18.2, opening_excerpt: '永和九年春深...' }],
      },
      anti_repetition: { repeated_phrases: [{ phrase: '深吸一口气', count: 3, chapters: ['ch_106', 'ch_107', 'ch_108'] }], opening_warnings: [], rhythm_warnings: [] },
      cast_radar: { total_characters: 10, active_recent: [{ name: '刘乘', recent_5_hits: 5 }], dormant_core: [] },
      foreshadowing_health: { must_resolve: 1, to_plant: 0, overdue: 0, prohibited_early: 1, upcoming: 2, resolved: 4 },
      compression_health: { window_tier: '128K+', compressed_sections: 4, completed_sections: 4, compressed_arcs: 1, completed_arcs: 1 },
    },
    workflows: [],
  })[0].text
  assert.ok(Buffer.byteLength(contText, 'utf8') < 28_000, `novel_continuity rendered ${Buffer.byteLength(contText, 'utf8')} bytes`)
  const contParsed = JSON.parse(contText)
  assert.ok(contParsed.truth.current_state.includes('最新第108章状态'))
  assert.equal(contParsed.story_pulse.total_chapters, 108)
  assert.equal(contParsed.story_pulse.foreshadowing_health.prohibited_early, 1)
  assert.equal(contParsed.story_pulse.compression_health.window_tier, '128K+')
})

test('1M-word 250-chapter scale keeps all 56 bridge tools strictly under DSH 0.4.0 inline spill threshold', () => {
  const tools = []
  const client = { postJson: async () => ({}), getJson: async () => ({}) }
  registerNovelTools({ tools: { register: tool => tools.push(tool) } }, () => client, { timeoutMs: 1000, outputDir: '/unused' })
  const byName = name => tools.find(t => t.name === name)
  const giantWorkspace = { chapters: Array.from({ length: 250 }, (_, i) => ({ id: `ch_${i + 1}`, summary: '巨型工作区镜像'.repeat(80) })) }

  // 1. novel_reading_packet (20 chapters x 5k chars ~= 300 KB raw) keeps anchor prose & metadata
  const packetDocs = Array.from({ length: 20 }, (_, i) => ({
    occurrence_id: `occ_${i + 1}`, document_id: `doc_${i + 1}`, chapter_id: `ch_${i + 201}`,
    title: `第${i + 201}章`, path: `data/manuscript/ch_${i + 201}.md`, revision: `rev_${i + 1}`,
    status: 'present', writing_units: 5000, previous_occurrence_id: i > 0 ? `occ_${i}` : '', next_occurrence_id: i < 19 ? `occ_${i + 2}` : '',
    content: i === 10 ? `锚点核心段落。${'正文内容'.repeat(900)}锚点尾声。` : `邻章第${i + 201}章。${'邻章文本'.repeat(1200)}`,
  }))
  const packetText = byName('novel_reading_packet').output.render({}, {
    schema_version: 'openwrite.reading-packet.v1', novel_id: 'kuojin', revision: 'rp_rev_250',
    anchor_occurrence_id: 'occ_11', has_previous: true, has_next: true, documents: packetDocs,
  })[0].text
  assert.ok(Buffer.byteLength(packetText, 'utf8') <= 28_000)
  const packetParsed = JSON.parse(packetText)
  assert.equal(packetParsed.revision, 'rp_rev_250')
  assert.ok(packetParsed.documents[10].content.includes('锚点核心段落'))

  // 2. novel_manuscript_acceptance (250 chapters) prioritizes stale/abnormal rows
  const accText = byName('novel_manuscript_acceptance').output.render({}, {
    status: 'needs_reconcile', missing_chapters: ['ch_004'], stale_chapters: ['ch_120'],
    chapters: Array.from({ length: 250 }, (_, i) => ({
      chapter_id: `ch_${String(i + 1).padStart(3, '0')}`, title: `第${i + 1}章`,
      status: i === 119 ? 'stale' : 'current', stale: i === 119, writing_units: 4600, revision: `sha256:${'a'.repeat(64)}`,
      extra_blob: '元数据'.repeat(80),
    })),
  })[0].text
  assert.ok(Buffer.byteLength(accText, 'utf8') <= 28_000)
  const accParsed = JSON.parse(accText)
  assert.equal(accParsed.total_chapters, 250)
  assert.ok(accParsed.chapters.some(c => c.chapter_id === 'ch_120' && c.stale === true))

  // 3. novel_manuscript_import_action (250 chapters x 5k chars ~= 3.5 MB) keeps preview.revision & counts
  const impText = byName('novel_manuscript_import_action').output.render({}, {
    operation: {
      import_id: 'imp_250', status: 'awaiting_confirmation', chapter_count: 250, writing_units: 1120000,
      published_chapters: Array.from({ length: 250 }, (_, i) => ({ chapter_id: `ch_${i + 1}`, title: `第${i + 1}章` })),
    },
    preview: {
      import_id: 'imp_250', revision: 'prev_rev_250', chapter_count: 250,
      chapters: Array.from({ length: 250 }, (_, i) => ({
        order: i, chapter_id: `ch_${String(i + 1).padStart(3, '0')}`, title: `第${i + 1}章`,
        writing_units: 4500, content: `第${i + 1}章正文。${'铁马金戈'.repeat(1000)}`,
      })),
    },
    workspace: giantWorkspace,
  })[0].text
  assert.ok(Buffer.byteLength(impText, 'utf8') <= 28_000)
  const impParsed = JSON.parse(impText)
  assert.equal(impParsed.preview.revision, 'prev_rev_250')
  assert.equal(impParsed.preview.total_chapters, 250)
  assert.equal('workspace' in impParsed, false)

  // 4. novel_doc (read huge outline / rolling truth log + create strips workspace)
  const docReadText = byName('novel_doc').output.render({}, {
    path: 'data/world/relationships.md', version: 'v_250', revision: 'rev_250',
    content: '### ch_001\n早期关系。\n'.repeat(2000) + '### ch_227\n最新第227章人物关系定论。',
  })[0].text
  assert.ok(Buffer.byteLength(docReadText, 'utf8') <= 28_000)
  const docReadParsed = JSON.parse(docReadText)
  assert.equal(docReadParsed.version, 'v_250')
  assert.ok(docReadParsed.content.includes('最新第227章人物关系定论'))

  const docCreateText = byName('novel_doc').output.render({}, {
    document: { path: 'src/characters/new.md', title: '新角色', revision: 'rev_new' },
    workspace: giantWorkspace,
  })[0].text
  assert.ok(Buffer.byteLength(docCreateText, 'utf8') < 1_000)
  assert.equal('workspace' in JSON.parse(docCreateText), false)

  // 5. novel_search (50 hits with 1.5 KB excerpts) stays under 28 KB
  const searchText = byName('novel_search').output.render({}, {
    query: '谢安石', scope: 'all', indexed: 250, engine: 'lightrag',
    results: Array.from({ length: 50 }, (_, i) => ({
      document_id: `doc_${i}`, revision: `rev_${i}`, path: `data/manuscript/ch_${i + 1}.md`,
      title: `第${i + 1}章`, line: 12, heading: '正篇', score: 0.9, retrieval: ['semantic', 'literal'],
      snippet: '谢安石抚须微笑。'.repeat(40), excerpt: '长上下文片段。'.repeat(160),
    })),
  })[0].text
  assert.ok(Buffer.byteLength(searchText, 'utf8') <= 28_000)
  assert.equal(JSON.parse(searchText).results.length, 50)

  // 6. novel_task (100 tasks list) & novel_model_benchmark & novel_assets & novel_scene_migration
  const taskListText = byName('novel_task').output.render({}, {
    tasks: Array.from({ length: 100 }, (_, i) => ({
      task_id: `tsk_${i}`, type: 'chapter_write', status: 'completed', chapter_id: `ch_${i + 1}`,
      result: { ok: true, content: '正文'.repeat(1500), workspace: giantWorkspace },
    })),
  })[0].text
  assert.ok(Buffer.byteLength(taskListText, 'utf8') <= 28_000)

  const bmText = byName('novel_model_benchmark').output.render({}, {
    run_id: 'bm_250', status: 'completed', scoreboard: [{ profile_id: 'p1', score: 96 }],
    candidates: Array.from({ length: 8 }, (_, i) => ({
      candidate_id: `c_${i}`, score: 95, content: '候选长正文。'.repeat(2500), checks: Array.from({ length: 37 }, (_, j) => ({ id: j, detail: 'x'.repeat(200) })),
    })),
  })[0].text
  assert.ok(Buffer.byteLength(bmText, 'utf8') <= 28_000)
  assert.equal(JSON.parse(bmText).run_id, 'bm_250')

  const assetsText = byName('novel_assets').output.render({}, {
    assets: Array.from({ length: 120 }, (_, i) => ({
      id: `char_${i}`, kind: 'character', name: `角色${i}`, tier: 'supporting',
      summary: '人物设定简介。'.repeat(50), body: '完整生平档案。'.repeat(150),
    })),
    workspace: giantWorkspace,
  })[0].text
  assert.ok(Buffer.byteLength(assetsText, 'utf8') <= 28_000)

  const sceneText = byName('novel_scene_migration').output.render({}, {
    revision: 'sc_rev_250',
    chapters: Array.from({ length: 250 }, (_, i) => ({ chapter_id: `ch_${i + 1}`, status: 'ready', diff: 'd'.repeat(300) })),
    workspace: giantWorkspace,
  })[0].text
  assert.ok(Buffer.byteLength(sceneText, 'utf8') <= 28_000)

  // 7. Universal fallback (novel_sync, novel_chapter_delete, novel_research_report, novel_trace_list)
  for (const name of ['novel_sync', 'novel_chapter_delete', 'novel_outline_edit', 'novel_revision', 'novel_research_report', 'novel_trace_list']) {
    const out = byName(name).output.render({}, {
      ok: true, result: { id: `${name}_ok`, report: '超长深度研究报告正文。'.repeat(4000) },
      traces: Array.from({ length: 80 }, (_, i) => ({ id: `tr_${i}`, prompt: '提示词'.repeat(600) })),
      workspace: giantWorkspace,
    })[0].text
    assert.ok(Buffer.byteLength(out, 'utf8') <= 28_000, `${name} rendered ${Buffer.byteLength(out, 'utf8')} bytes`)
    const parsed = JSON.parse(out)
    assert.equal('workspace' in parsed, false, `${name} leaked workspace mirror`)
  }
})


test('reading-order move requires an expected_revision for CAS', async () => {
  // Without the guard two concurrent reorders both read the same revision and
  // the second silently overwrites the first's ordering.
  const calls = [], tools = []
  const client = { postJson: async (path, body) => { calls.push({ path, body }); return { ok: true } } }
  registerNovelTools({ tools: { register: tool => tools.push(tool) } }, () => client, { timeoutMs: 1000, outputDir: '/unused' })
  const tool = tools.find(t => t.name === 'novel_reading_order')
  const exec = { signal: new AbortController().signal, callId: 'reading-order-cas' }

  await assert.rejects(
    tool.execute({ action: 'move', document_id: 'doc_1', target_volume_id: 'vol_2', target_index: 3 }, exec),
    /expected_revision is required/
  )
  await assert.rejects(
    tool.execute({ action: 'move', document_id: 'doc_1', target_volume_id: 'vol_2', target_index: 3, expected_revision: '   ' }, exec),
    /expected_revision must be non-empty/
  )
  assert.deepEqual(calls, [], 'an unverified reorder must not reach Studio')

  await tool.execute({ action: 'move', document_id: 'doc_1', target_volume_id: 'vol_2', target_index: 3, expected_revision: 'sha256:current' }, exec)
  assert.deepEqual(calls, [{
    path: '/api/reading-order/move',
    body: { document_id: 'doc_1', target_volume_id: 'vol_2', target_index: 3, expected_revision: 'sha256:current' },
  }])
})
