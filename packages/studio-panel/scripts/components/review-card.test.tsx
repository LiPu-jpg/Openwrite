import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NovelReviewCard } from '../../src/client/ReviewCard.tsx'
import { consumeRevealTarget, registerTabActivator } from '../../src/client/view-navigation.ts'
import { workbenchStore, type WorkbenchSnapshot } from '../../src/client/WorkbenchStore.ts'
import { zh, type StudioPanelKey } from '../../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  MarkdownText: ({ text }: { text: string }) => <span>{text}</span>,
}))

const t = (key: StudioPanelKey): string => zh[key] ?? key

const CHAPTER_PATH = 'data/manuscript/arc_001/ch_001.md'

function sampleSnapshot(): WorkbenchSnapshot {
  return {
    connection: 'online',
    context: { workspaceId: 'ws-1', root: '/books/fog', sessionId: 's-1' },
    contextEpoch: 1,
    workspaceError: null,
    projectTitle: '长夜星河志',
    currentChapterId: 'ch_001',
    activeChapterPath: '',
    chapters: [{
      id: 'ch_001',
      documentId: 'doc_1',
      occurrenceId: 'occ_1',
      volumeId: 'vol_1',
      status: 'active',
      path: CHAPTER_PATH,
      title: '第1章 长夜渡口',
      subtitle: '',
      revision: 'rev-1',
      readingIndex: 1,
      writingUnits: 522,
      updatedAt: '2026-12-28T00:00:00.000Z',
      review: {
        score: 99, passed: true, issues: 1, issueDetails: [],
        stale: false, reviewedAt: '', sourceRevision: '', currentSourceRevision: '',
      },
    }],
    writingProgress: { bookUnits: 522, bookTarget: 100000, chapterTarget: 3000 },
    workspace: null,
    tasks: null,
    activeTasks: 0,
    editorStatus: 'saved',
    editorMessage: '',
    epochs: {
      workspace: 1, manuscript: 1, outline: 1, assets: 1, tasks: 1,
      benchmark: 1, models: 1, dag: 1, graph: 1, research: 1, revisions: 1,
    },
    lastUpdatedAt: 1,
  }
}

describe('NovelReviewCard', () => {
  let getSpy: ReturnType<typeof vi.spyOn>
  let activeSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    getSpy = vi.spyOn(workbenchStore, 'getSnapshot').mockReturnValue(sampleSnapshot())
    activeSpy = vi.spyOn(workbenchStore, 'setActiveChapter').mockImplementation(() => {})
    consumeRevealTarget(CHAPTER_PATH)
  })

  afterEach(() => {
    registerTabActivator(null)
    getSpy.mockRestore()
    activeSpy.mockRestore()
    document.body.innerHTML = ''
  })

  it('expands a Review v2 payload, switches to Creation, and queues exact quote reveal', () => {
    const tabClicks: string[] = []
    const tablist = document.createElement('div')
    tablist.setAttribute('data-conversation-tabs', '')
    const creationTab = document.createElement('button')
    creationTab.setAttribute('role', 'tab')
    creationTab.setAttribute('aria-selected', 'false')
    creationTab.textContent = zh['view.creation']
    creationTab.addEventListener('click', () => tabClicks.push('creation'))
    tablist.appendChild(creationTab)
    document.body.appendChild(tablist)

    const payload = {
      result: {
        ok: true,
        chapter_id: 'ch_001',
        passed: true,
        score: 99,
        issues: 1,
        summary: '质量 99分，覆盖率 100%，交付状态 pass',
        review_v2: {
          quality_score: 99,
          coverage: 1,
          execution_status: 'completed',
          gate_status: 'pass',
          delivery_status: 'pass',
        },
        issue_details: [{
          id: 'iss_1',
          dimension: 22,
          review_severity: 'warning',
          revision_priority: 'medium',
          category: '文风与表达',
          summary: '渡房撤退前可再收紧一句听觉细节。',
          quote: '李青瞳孔微微一缩，一把将昏迷的沈澜扶起背上肩头。',
          suggestion: '补充江面破浪声压过雨声的短句。',
        }],
      },
    }

    const block = {
      kind: 'tool-result',
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    }

    render(<NovelReviewCard {...({ block, t } as never)} />)

    const header = screen.getByRole('button')
    expect(header.textContent).toContain('ch_001')
    expect(header.textContent).toContain('99')
    expect(header.textContent).toContain('100%')

    // Keyboard toggle opens the report.
    fireEvent.keyDown(header, { key: 'Enter' })
    expect(screen.getByText('渡房撤退前可再收紧一句听觉细节。')).not.toBeNull()

    // Clicking "在创作台查看" selects the chapter and activates the Creation tab.
    fireEvent.click(screen.getByRole('button', { name: zh['review.openInCreation'] }))
    expect(activeSpy).toHaveBeenCalledWith(CHAPTER_PATH)
    expect(tabClicks).toEqual(['creation'])

    // Clicking the issue quote queues a reveal target for Vditor and switches to Creation.
    fireEvent.click(screen.getByTitle(zh['review.revealQuote']))
    expect(consumeRevealTarget(CHAPTER_PATH)).toEqual({
      path: CHAPTER_PATH,
      quote: '李青瞳孔微微一缩，一把将昏迷的沈澜扶起背上肩头。',
      line: undefined,
    })
    expect(tabClicks).toEqual(['creation', 'creation'])
  })

  it('renders running label and raw JSON fallback for unexpected payloads', () => {
    const running = render(<NovelReviewCard {...({ block: { name: 'novel_review_chapter' }, t } as never)} />)
    expect(running.container.textContent).toContain(zh['review.running'])
    running.unmount()

    const raw = render(<NovelReviewCard {...({
      block: { kind: 'tool-result', isError: true, content: [{ type: 'text', text: 'raw failure text' }] },
      t,
    } as never)} />)
    fireEvent.click(raw.getByRole('button'))
    expect(raw.container.textContent).toContain('raw failure text')
  })

  it('recovers passed review_v2 report when DSH 0.4.0 spill-policy truncates the middle of JSON', () => {
    const spilled = `{
  "result": {
    "ok": true,
    "chapter_id": "ch_001",
    "passed": true,
    "score": 99,
    "issues": 1,
    "summary": "质量 99分，覆盖率 100%，交付状态 pass",
    "review_v2": {
      "quality_score": 99,
      "coverage": 1,
      "execution_status": "completed",
      "gate_status": "pass",
      "delivery_status": "pass"
    },
    "issue_details": [
      {
        "id": "iss_spill",
        "dimension": 22,
        "review_severity": "warning",
        "revision_priority": "medium",
        "summary": "可补充破浪声细节。",
        "quote": "李青瞳孔微微一缩。",
        "suggestion": "加一句听觉描写。"
      }
    ],
    "checks": [
      { "dimension": 1, "name": "截断处

[...]

  "dog_delivery": { "status": "pass" }
}

(Output truncated; 48200 bytes omitted. Full formatted result stored at: /tmp/dsh-spill/novel_review_chapter.txt. Use read with offset/limit, or grep this path to search within it.)`

    render(<NovelReviewCard {...({
      block: { kind: 'tool-result', isError: false, content: [{ type: 'text', text: spilled }] },
      t,
    } as never)} />)

    const header = screen.getByRole('button')
    expect(header.getAttribute('data-state')).toBe('ok')
    expect(header.textContent).toContain('ch_001')
    expect(header.textContent).toContain('99')
    fireEvent.click(header)
    expect(screen.getByText('可补充破浪声细节。')).not.toBeNull()
    expect(screen.getByRole('button', { name: zh['review.openInCreation'] })).not.toBeNull()
  })

  it('activates Creation via ViewsMoreMenu overflow when mobile tab bar folds tabs into overflow', () => {
    const activated: string[] = []
    const menuClicks: string[] = []
    registerTabActivator((viewId) => { activated.push(viewId) })

    const tabRow = document.createElement('div')
    const tablist = document.createElement('div')
    tablist.setAttribute('data-conversation-tabs', '')
    const moreBtn = document.createElement('button')
    moreBtn.setAttribute('aria-haspopup', 'menu')
    moreBtn.setAttribute('aria-expanded', 'false')
    moreBtn.addEventListener('click', () => {
      moreBtn.setAttribute('aria-expanded', 'true')
      const menu = document.createElement('div')
      menu.setAttribute('role', 'menu')
      const item = document.createElement('button')
      item.setAttribute('role', 'menuitem')
      item.textContent = zh['view.creation']
      item.addEventListener('click', () => { menuClicks.push('creation') })
      menu.appendChild(item)
      document.body.appendChild(menu)
    })
    tabRow.append(tablist, moreBtn)
    document.body.appendChild(tabRow)

    render(<NovelReviewCard {...({
      block: {
        kind: 'tool-result',
        isError: false,
        content: [{
          type: 'text',
          text: JSON.stringify({
            result: { ok: true, chapter_id: 'ch_001', passed: true, score: 95, issues: 0, summary: 'ok', issue_details: [] },
          }),
        }],
      },
      t,
    } as never)} />)

    fireEvent.click(screen.getByRole('button', { name: /novel_review_chapter/ }))
    fireEvent.click(screen.getByRole('button', { name: zh['review.openInCreation'] }))
    expect(activated).toEqual(['openwrite.creation'])
    expect(menuClicks).toEqual(['creation'])
  })
})
