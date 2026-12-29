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

  // 3. novel_context_preview deduplicates 250 KB copies down to <30 KB while keeping agent_payload
  const payload = '上下文正文'.repeat(3000)
  const bigCtx = {
    chapter_id: 'ch_108', target_words: 4000,
    markdown: payload, agent_payload: payload, writer_messages: [{ role: 'user', content: payload }],
    review_payload: payload, document_inventory: Array.from({ length: 120 }, (_, i) => ({ path: `ch_${i}.md`, snippet: 'x'.repeat(400) })),
    manifest: { items: [{ section: 'continuity', tokens: 12000, sources: [{ path: 'ch_107.md', text: 'y'.repeat(5000) }] }] },
    characters: [{ id: 'c1', name: '刘乘', tier: 'protagonist', summary: '主角' }],
  }
  const ctxText = byName('novel_context_preview').output.render({}, bigCtx)[0].text
  assert.ok(Buffer.byteLength(ctxText, 'utf8') < 30_000, `novel_context_preview rendered ${Buffer.byteLength(ctxText, 'utf8')} bytes`)
  const ctxParsed = JSON.parse(ctxText)
  assert.equal(ctxParsed.chapter_id, 'ch_108')
  assert.ok(typeof ctxParsed.agent_payload === 'string' && ctxParsed.agent_payload.length > 1000)
  assert.equal('writer_messages' in ctxParsed, false)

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

  // 6. novel_continuity bounds giant truth logs to recent tail
  const contText = byName('novel_continuity').output.render({}, {
    foreshadowing: { total: 3, nodes: [] },
    truth: { current_state: '早期'.repeat(8000) + '最新第108章状态', ledger: '账本'.repeat(8000), relationships: '关系'.repeat(8000) },
    workflows: [],
  })[0].text
  assert.ok(Buffer.byteLength(contText, 'utf8') < 30_000, `novel_continuity rendered ${Buffer.byteLength(contText, 'utf8')} bytes`)
  assert.ok(JSON.parse(contText).truth.current_state.includes('最新第108章状态'))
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
