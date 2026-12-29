import { probeExternalBackend } from './managed-runtime.js';
import { mkdir } from 'node:fs/promises';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { Service } from '@deepseek-ai/cordis';
import { StudioClient, StudioError, isTransientSocketReset, workspaceRootHeaders, workspaceRootsEqual, mutationAffectsState } from './client.js';
import { workspaceContextFromExec } from './tools.js';
export const CONFIG_ROUTE = '/studio-panel/config.json';
export const API_PROXY_ROUTE = '/studio-panel/api';
export const EVENTS_ROUTE = '/studio-panel/events';
export const INVALIDATION_ROUTE = '/studio-panel/invalidation.json';
export const WORKSPACE_DIR_ROUTE = '/studio-panel/workspace-dir';
const INVALID_DIR_SEGMENT_RE = /[\\/:*?"<>|]/;
/** Validate a single relative folder segment (platform category or project directory name). */
function validateDirectorySegment(value, label, maxLength) {
    if (typeof value !== 'string')
        throw new StudioError(`${label} must be a string`, 400, 'INVALID_INPUT');
    const trimmed = value.trim();
    if (trimmed === '')
        throw new StudioError(`${label} cannot be empty`, 400, 'INVALID_INPUT');
    if (trimmed.length > maxLength || /[\x00-\x1f]/.test(trimmed)) {
        throw new StudioError(`${label} cannot contain control characters and must be at most ${maxLength} characters`, 400, 'INVALID_INPUT');
    }
    if (trimmed === '.' || trimmed === '..' || trimmed.includes('..') || INVALID_DIR_SEGMENT_RE.test(trimmed) || trimmed.endsWith('.')) {
        throw new StudioError(`${label} must be a single safe directory name without separators or traversal`, 400, 'INVALID_INPUT');
    }
    return trimmed;
}
function isFrameworkDirectory(root) {
    return existsSync(join(root, 'pyproject.toml')) && existsSync(join(root, 'tools', 'studio.py'));
}
const PROXY_TIMEOUT_MS = 60_000;
/** Cap for the best-effort upstream context_epoch read; never blocks a snapshot longer. */
const CONTEXT_EPOCH_TIMEOUT_MS = 5_000;
/** Every browser write path the proxy forwards. Exported for the regression test. */
export const WRITABLE_PATHS = new Set([
    'writing-assets',
    'arc-reconcile',
    'assets',
    'assets/update',
    'assets/package/import',
    'outline/edit',
    'rolling-plans',
    'narrative-forecasts',
    'sync',
    'import/preview',
    'import',
    'manuscript-imports/prepare',
    'manuscript-imports/structure',
    'manuscript-imports/confirm',
    'manuscript-imports/run',
    'manuscript-imports/discard',
    'project-archives/create',
    'project-archives/restore/preview',
    'project-archives/restore',
    'reading-order/move',
    'scenes/migration/apply',
    'scenes/migration/rollback',
    'scenes/metadata',
    'scenes/move',
    'tasks',
    'benchmarks',
    'document',
    'document/change-plan',
    'structured/change-plan',
    'manuscript-editing',
    'manuscript/drafts/restore',
    'manuscript/acceptance/baseline',
    'manuscript/acceptance/external',
    'manuscript/acceptance/reconcile',
    'manuscript/acceptance/ack',
    'manuscript/acceptance/abandon',
    'review/history',
    'project/init',
    'project/metadata',
    'model',
    'model/test',
    'model/embedding/test',
    'model/embedding',
    'model/embedding/select',
    'model/embedding/delete',
    'model/profiles',
    'model/profiles/delete',
    // The two-step delete the panel drives: preview first, then the real delete.
    'model/profiles/delete-preview',
    'model/routes',
    // One profile that calls a model of the host's own directory.
    'model/host-profiles',
    'chapter/delete-batch',
    'research/settings',
    'research/preferences',
]);
export const WRITABLE_PATH_RE = /^(?:tasks\/[A-Za-z0-9_-]+\/(?:cancel|retry|confirm)|revisions\/(?:selection|from-review|rev_[A-Za-z0-9_-]+\/(?:apply|reject|regenerate)))$/;
/**
 * Paths whose payload is global, not project-scoped.
 *
 * The model profile library lives outside every project — Studio keeps it in
 * the user's preferences directory (`model-profiles.json`), and every model
 * route is registered with `requires_project=False`. The host settings dialog
 * is the one surface that is opened *without* a bound workspace, so these
 * paths must be reachable without a workspace id: the browser sends no
 * `X-Dsh-Workspace-Id` and the proxy forwards the call without a project
 * root, exactly as the contract's project-free routes expect.
 *
 * Every other proxied path stays fail-closed on a missing workspace id.
 */
export const GLOBAL_PATHS = new Set([
    'model',
    'model/test',
    'model/embedding',
    'model/embedding/test',
    'model/embedding/select',
    'model/embedding/delete',
    'model/profiles',
    'model/profiles/delete',
    'model/profiles/delete-preview',
    'model/routes',
    'model/host-models',
    'model/host-profiles',
    'research/preferences',
]);
/** Mutation/SSE state bucket key for context-less (legacy) mutations. */
const LEGACY_ROOT_KEY = '';
function sendJson(res, status, payload) {
    const body = Buffer.from(JSON.stringify(payload));
    res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-cache',
        'content-length': String(body.length),
    });
    res.end(body);
}
/**
 * Ceiling for one proxied request body. The runtime route already caps its
 * uploads at 1 KiB; without a cap here an authenticated browser session can
 * push an unbounded body into the host process's memory.
 */
const MAX_PROXY_BODY_BYTES = 64 * 1024 * 1024;
/** Ceiling for one proxied download (export / project archive). Matches StudioClient MAX_DOWNLOAD_BYTES. */
const MAX_PROXY_DOWNLOAD_BYTES = 256 * 1024 * 1024;
/** Per-stream ceiling on undelivered SSE bytes before the stream is dropped. */
const MAX_SSE_PENDING_BYTES = 8 * 1024 * 1024;
/** Concurrent invalidation streams allowed per workspace root. */
const MAX_SSE_STREAMS_PER_ROOT = 64;
/** Reap an SSE connection that has been silent this long (half-open peers). */
const SSE_IDLE_TIMEOUT_MS = 120_000;
async function readBody(req) {
    const iterator = req[Symbol.asyncIterator];
    if (iterator === undefined)
        return Buffer.alloc(0);
    const chunks = [];
    let total = 0;
    for await (const chunk of iterator.call(req)) {
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        total += bytes.byteLength;
        if (total > MAX_PROXY_BODY_BYTES) {
            throw new StudioError(`Proxied request body exceeds ${MAX_PROXY_BODY_BYTES} bytes`, 413, 'PAYLOAD_TOO_LARGE');
        }
        chunks.push(bytes);
    }
    return Buffer.concat(chunks);
}
function resourceForPath(path) {
    if (path.startsWith('/api/manuscript-imports'))
        return 'tasks';
    if (path.startsWith('/api/project-archives'))
        return 'workspace';
    if (path.startsWith('/api/document') || path.startsWith('/api/write') || path.startsWith('/api/manuscript/'))
        return 'manuscript';
    if (path.startsWith('/api/outline'))
        return 'outline';
    if (path.startsWith('/api/scenes'))
        return 'outline';
    if (path.startsWith('/api/assets'))
        return 'assets';
    if (path.startsWith('/api/tasks') || path.startsWith('/api/review'))
        return 'tasks';
    if (path.startsWith('/api/benchmarks'))
        return 'benchmark';
    if (path.startsWith('/api/model'))
        return 'models';
    if (path.startsWith('/api/research'))
        return 'research';
    if (path.startsWith('/api/manuscript-editing'))
        return 'manuscript';
    if (path.startsWith('/api/revisions'))
        return 'revisions';
    return 'workspace';
}
function compactTaskList(bytes, pathPart, method) {
    if (method !== 'GET' || pathPart !== 'tasks')
        return bytes;
    try {
        const envelope = JSON.parse(bytes.toString('utf8'));
        const data = envelope['data'];
        if (data === undefined || !Array.isArray(data['tasks']))
            return bytes;
        const tasks = data['tasks'].map((raw) => {
            if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
                return raw;
            const task = raw;
            const result = task['result'] !== null && typeof task['result'] === 'object' && !Array.isArray(task['result'])
                ? task['result']
                : null;
            const reviewV2 = result?.['review_v2'] !== null && typeof result?.['review_v2'] === 'object' && !Array.isArray(result?.['review_v2'])
                ? result['review_v2']
                : null;
            const reviewResult = task['type'] === 'chapter_review' && result !== null
                ? {
                    score: result['score'],
                    passed: result['passed'],
                    issues: result['issues'],
                    summary: result['summary'],
                    review_v2: reviewV2 === null ? undefined : {
                        schema_version: reviewV2['schema_version'],
                        execution_status: reviewV2['execution_status'],
                        quality_score: reviewV2['quality_score'],
                        coverage: reviewV2['coverage'],
                        gate_status: reviewV2['gate_status'],
                        delivery_status: reviewV2['delivery_status'],
                        production_gate_status: reviewV2['production_gate_status'],
                        freshness_status: reviewV2['freshness_status'],
                        source_revision: reviewV2['source_revision'],
                        current_source_revision: reviewV2['current_source_revision'],
                    },
                    issue_details: Array.isArray(result['issue_details'])
                        ? result['issue_details'].map((rawIssue) => {
                            const issue = rawIssue !== null && typeof rawIssue === 'object' && !Array.isArray(rawIssue)
                                ? rawIssue
                                : {};
                            return {
                                severity: issue['severity'],
                                review_severity: issue['review_severity'],
                                revision_priority: issue['revision_priority'],
                                legacy_severity: issue['legacy_severity'],
                                dimension: issue['dimension'],
                                category: issue['category'],
                                summary: issue['summary'] ?? issue['description'],
                            };
                        })
                        : [],
                }
                : null;
            const benchmarkResult = task['type'] === 'model_benchmark' && result !== null
                ? {
                    run_id: result['run_id'], status: result['status'], artifact_path: result['artifact_path'],
                    context_hash: result['context_hash'], summary: result['summary'],
                }
                : null;
            return {
                task_id: task['task_id'],
                type: task['type'],
                status: task['status'],
                phase: task['phase'],
                phase_index: task['phase_index'],
                progress: task['progress'],
                chapter_id: task['chapter_id'],
                input_summary: task['input_summary'],
                error: task['error'],
                retryable: task['retryable'],
                attempt: task['attempt'],
                created_at: task['created_at'],
                updated_at: task['updated_at'],
                started_at: task['started_at'],
                completed_at: task['completed_at'],
                result_ref: task['result_ref'],
                schema_version: task['schema_version'],
                result: reviewResult ?? benchmarkResult,
            };
        });
        return Buffer.from(JSON.stringify({ ...envelope, data: { ...data, tasks } }));
    }
    catch {
        return bytes;
    }
}
/** Read a single-valued request header (node lowercases header names). */
function headerValue(req, name) {
    const value = req.headers?.[name];
    return typeof value === 'string' && value !== '' ? value : undefined;
}
/** Read the `?workspace=` query parameter of a route URL. */
function workspaceParam(req) {
    const value = new URL(req.url ?? '/', 'http://localhost').searchParams.get('workspace');
    return value === null || value === '' ? undefined : value;
}
/** Single host-side boundary shared by agent tools, browser proxy and live invalidation. */
export class NovelDomainService extends Service {
    toolOptions;
    client;
    authorizeRequest;
    connect;
    managed;
    probeExternal;
    baseUrl;
    resolveWorkspace;
    /** Undelivered SSE bytes per stream, for backpressure (see notifyMutation). */
    streamPending = new Map();
    /** Per-root invalidation state, keyed by canonical workspace root ('' = legacy). */
    roots = new Map();
    /** Open SSE connections bound to the root key they subscribed to. */
    streams = new Map();
    constructor(ctx, options) {
        super(ctx, 'novelDomain');
        this.toolOptions = { timeoutMs: options.timeoutMs, ...(options.outputDir ? { outputDir: options.outputDir } : {}) };
        this.connect = options.connect;
        this.managed = options.managed ?? (options.connect !== undefined);
        this.probeExternal = options.probeExternal;
        this.authorizeRequest = options.authorizeRequest;
        this.baseUrl = options.baseUrl.replace(/\/+$/, '');
        this.resolveWorkspace = options.resolveWorkspace;
        this.client = new StudioClient({
            connect: options.connect,
            externalMode: !this.managed,
            baseUrl: this.baseUrl,
            timeoutMs: options.timeoutMs,
            onMutation: (path, context) => this.notifyMutation(path, context),
        });
    }
    /**
     * Factory for the tool surface: every tool execution derives its own
     * request-scoped client from the dsh session context (fail closed).
     */
    clientFactory() {
        return exec => this.client.scoped(workspaceContextFromExec(exec));
    }
    /** Record a mutation under its root and broadcast only to that root's SSE connections. */
    notifyMutation(path, context) {
        const root = context?.workspaceRoot ?? LEGACY_ROOT_KEY;
        const state = this.roots.get(root) ?? { revision: 0, lastMutation: { revision: 0, resource: 'workspace', path: '' } };
        state.revision += 1;
        state.lastMutation = { revision: state.revision, resource: resourceForPath(path), path };
        this.roots.set(root, state);
        const event = JSON.stringify({ workspace_root: root, ...state.lastMutation });
        const payload = `event: invalidate\ndata: ${event}\n\n`;
        for (const [stream, key] of this.streams) {
            if (key !== root)
                continue;
            // Honour backpressure. `write()` returning false means the socket is not
            // draining; without a `drain` listener the host buffers every event for a
            // stalled client without bound. Track pending bytes and drop a stream that
            // falls too far behind — EventSource reconnects and catches up from the
            // revision in the ready event.
            const pending = (this.streamPending.get(stream) ?? 0) + Buffer.byteLength(payload);
            if (pending > MAX_SSE_PENDING_BYTES) {
                this.streamPending.delete(stream);
                this.streams.delete(stream);
                try {
                    stream.end();
                }
                catch { /* already disconnected */ }
                continue;
            }
            const drained = stream.write(payload);
            if (drained === false) {
                this.streamPending.set(stream, pending);
                const onDrain = () => {
                    if (typeof stream.off === 'function')
                        stream.off('drain', onDrain);
                    else
                        stream.removeListener?.('drain', onDrain);
                    const left = Math.max(0, (this.streamPending.get(stream) ?? 0) - Buffer.byteLength(payload));
                    if (left === 0)
                        this.streamPending.delete(stream);
                    else
                        this.streamPending.set(stream, left);
                };
                stream.on?.('drain', onDrain);
            }
            else {
                this.streamPending.delete(stream);
            }
        }
    }
    /** Snapshot of one root's invalidation state (zero revision when never mutated). */
    snapshotFor(root) {
        const state = this.roots.get(root);
        if (state === undefined)
            return { revision: 0, resource: null, path: null, workspace_root: root };
        return { workspace_root: root, ...state.lastMutation };
    }
    /**
     * Best-effort read of the upstream per-root context epoch (the only signal
     * that background task transitions bump). ANY failure — network, non-2xx,
     * missing/invalid field — degrades to null so the caller omits the field;
     * this helper never throws and never breaks a snapshot.
     */
    async fetchContextEpoch(root, id, signal) {
        try {
            const timeout = AbortSignal.timeout(CONTEXT_EPOCH_TIMEOUT_MS);
            const payload = await this.client
                .scoped({ workspaceRoot: root, workspaceId: id })
                .getJson('/api/workspace/context', {}, signal === undefined ? timeout : AbortSignal.any([timeout, signal]));
            const epoch = payload?.['context_epoch'];
            return typeof epoch === 'number' && Number.isFinite(epoch) ? epoch : null;
        }
        catch {
            return null;
        }
    }
    /**
     * Resolve a browser-supplied workspace id through the host registry, failing
     * closed per the contract: missing id → 400 WORKSPACE_CONTEXT_MISSING, no
     * registry → 503 WORKSPACE_REGISTRY_UNAVAILABLE, unknown id → 400 WORKSPACE_UNKNOWN.
     */
    /**
     * The workspace a browser view belongs to, for invalidation only.
     *
     * An unknown or absent workspace id resolves to the global bucket rather
     * than to a rejection: the payload of a global path does not depend on the
     * workspace, so a stale id must not turn a readable answer into an error.
     */
    viewerRoot(id) {
        if (id === undefined || id === '')
            return LEGACY_ROOT_KEY;
        if (this.resolveWorkspace === undefined)
            return LEGACY_ROOT_KEY;
        const root = this.resolveWorkspace(id);
        return root === undefined || root === null ? LEGACY_ROOT_KEY : root;
    }
    resolveBrowserWorkspace(id) {
        if (id === undefined) {
            return { rejection: { status: 400, code: 'WORKSPACE_CONTEXT_MISSING', message: 'missing workspace id (x-dsh-workspace-id header or ?workspace= param)' } };
        }
        if (this.resolveWorkspace === undefined) {
            return { rejection: { status: 503, code: 'WORKSPACE_REGISTRY_UNAVAILABLE', message: 'host workspaceRegistry service is not available' } };
        }
        const root = this.resolveWorkspace(id);
        if (root === null) {
            return { rejection: { status: 503, code: 'WORKSPACE_REGISTRY_UNAVAILABLE', message: 'host workspaceRegistry service is not available' } };
        }
        if (root === undefined) {
            return { rejection: { status: 400, code: 'WORKSPACE_UNKNOWN', message: `workspace id is not registered: ${id}` } };
        }
        return { root, id };
    }
    static sendRejection(res, rejection) {
        sendJson(res, rejection.status, { error: rejection.message, code: rejection.code });
    }
    registerWebRoutes(ctx) {
        const register = route => {
            const guarded = {
                ...route,
                auth: 'required',
                handler: (req, res, peer) => {
                    const rejection = this.authorizeRequest?.(req.headers ?? {}, req, peer);
                    if (rejection !== undefined) {
                        sendJson(res, rejection, { error: 'dsh browser authentication required' });
                        return;
                    }
                    return route.handler(req, res, peer);
                },
            };
            return ctx.webServer.register(guarded);
        };
        // These responses belong to this webServer injection scope. Removing a
        // route does not close requests already handled by it; end them explicitly
        // so EventSource reconnects to the newly mounted plugin after a reload.
        const responses = new Set();
        /** Responses the dispose cleanup already answered; handlers must not write again. */
        const finalized = new Set();
        const lifetime = new AbortController();
        let disposed = false;
        ctx.effect(() => () => {
            disposed = true;
            lifetime.abort();
            for (const response of responses) {
                this.streams.delete(response);
                this.streamPending.delete(response);
                finalized.add(response);
                // A response the handler has not started must not be ended with no
                // status and no body: Node silently drops the later writeHead/end, so
                // the browser sees an empty 200 and pollInvalidation throws on .json(),
                // flipping the panel to "offline" on a mere plugin reload.
                try {
                    if (response.headersSent !== true) {
                        response.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
                        response.end(JSON.stringify({ error: 'novel-domain is reloading', code: 'NOVEL_DOMAIN_DISPOSED' }));
                    }
                    else if (response.writableEnded !== true) {
                        response.end();
                    }
                }
                catch { /* already disconnected */ }
            }
            responses.clear();
            // Do NOT clear `finalized`: a handler suspended on its upstream epoch read
            // resumes after this cleanup and must still see that its response was
            // already answered, or it writes a second status into a closed socket.
        }, 'novel-domain: close live invalidation responses');
        ctx.effect(() => register({
            kind: 'exact',
            path: CONFIG_ROUTE,
            handler: async (req, res) => {
                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    res.writeHead(405);
                    res.end();
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
                // In managed mode `this.baseUrl` is only the configured default (often
                // the never-bound 127.0.0.1:4567); the real backend is the one `connect()`
                // resolves. In external mode, probe `/api/health` so an unreachable
                // server is reported as `available: false` instead of falsely healthy.
                const managed = this.managed;
                let studioUrl = this.baseUrl;
                let available = true;
                if (managed && this.connect !== undefined) {
                    try {
                        const connection = await this.connect();
                        if (connection !== undefined)
                            studioUrl = connection.baseUrl;
                    }
                    catch {
                        available = false;
                    }
                }
                else if (!managed) {
                    const probe = this.probeExternal
                        ? await this.probeExternal()
                        : await probeExternalBackend(this.baseUrl);
                    available = probe.available;
                }
                res.end(JSON.stringify(available
                    ? { studioUrl, managed }
                    : { studioUrl, managed, available: false }));
            },
        }), 'novel-domain: config route');
        ctx.effect(() => register({
            kind: 'prefix',
            path: API_PROXY_ROUTE,
            handler: this.createProxyHandler(lifetime.signal, responses),
        }), 'novel-domain: API proxy');
        ctx.effect(() => register({
            kind: 'exact',
            path: INVALIDATION_ROUTE,
            handler: async (req, res) => {
                if (disposed) {
                    sendJson(res, 503, { error: 'novel-domain is reloading', code: 'NOVEL_DOMAIN_DISPOSED' });
                    return;
                }
                if (req.method !== 'GET' && req.method !== 'HEAD') {
                    res.writeHead(405);
                    res.end();
                    return;
                }
                const resolved = this.resolveBrowserWorkspace(workspaceParam(req));
                if ('rejection' in resolved) {
                    NovelDomainService.sendRejection(res, resolved.rejection);
                    return;
                }
                const snapshot = this.snapshotFor(resolved.root);
                // Merge the upstream context epoch (omitted when unreadable): this is
                // how polling clients observe background task transitions that never
                // touch the bridge-local revision.
                responses.add(res);
                try {
                    const contextEpoch = await this.fetchContextEpoch(resolved.root, resolved.id, lifetime.signal);
                    // Check `disposed` while still registered: deleting `res` first made
                    // this guard unreachable, and the cleanup then ended an unstarted
                    // response as an empty 200.
                    if (disposed || finalized.has(res)) {
                        // Already answered by the dispose cleanup: its 503 notice stands.
                        if (!finalized.has(res)) {
                            sendJson(res, 503, { error: 'novel-domain is reloading', code: 'NOVEL_DOMAIN_DISPOSED' });
                        }
                        return;
                    }
                    sendJson(res, 200, contextEpoch === null ? snapshot : { ...snapshot, context_epoch: contextEpoch });
                }
                finally {
                    responses.delete(res);
                }
            },
        }), 'novel-domain: invalidation snapshot');
        ctx.effect(() => register({
            kind: 'exact',
            path: EVENTS_ROUTE,
            handler: async (req, res) => {
                if (disposed || finalized.has(res)) {
                    // A reload ends every live response with a 503 notice; a handler that
                    // resumes afterwards must not write to it again.
                    if (!finalized.has(res)) {
                        sendJson(res, 503, { error: 'novel-domain is reloading', code: 'NOVEL_DOMAIN_DISPOSED' });
                    }
                    return;
                }
                if (req.method !== 'GET') {
                    res.writeHead(405);
                    res.end();
                    return;
                }
                const resolved = this.resolveBrowserWorkspace(workspaceParam(req));
                if ('rejection' in resolved) {
                    NovelDomainService.sendRejection(res, resolved.rejection);
                    return;
                }
                // Cap concurrent streams per root, and reap connections whose peer
                // vanished without FIN/RST (sleep, Wi-Fi handoff) — those never emit
                // 'close', so both maps and the socket leak until OS keepalive.
                let live = 0;
                for (const key of this.streams.values())
                    if (key === resolved.root)
                        live += 1;
                if (live >= MAX_SSE_STREAMS_PER_ROOT) {
                    sendJson(res, 429, { error: 'Too many live invalidation streams for this workspace', code: 'SSE_LIMIT' });
                    return;
                }
                res.writeHead(200, {
                    'content-type': 'text/event-stream',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                responses.add(res);
                this.streams.set(res, resolved.root);
                const dispose = () => { this.streams.delete(res); this.streamPending.delete(res); responses.delete(res); };
                res.on?.('close', dispose);
                res.on?.('error', dispose);
                res.setTimeout?.(SSE_IDLE_TIMEOUT_MS, () => { dispose(); try {
                    res.end();
                }
                catch { /* already gone */ } });
                // The ready event carries the upstream context epoch when it is
                // readable; the stream waits for the fetch to settle (capped at
                // CONTEXT_EPOCH_TIMEOUT_MS), never longer. A client gone by then
                // simply never gets the ready event — polling carries epochs anyway.
                const revision = this.roots.get(resolved.root)?.revision ?? 0;
                const contextEpoch = await this.fetchContextEpoch(resolved.root, resolved.id, lifetime.signal);
                // The dispose cleanup may have ended this response already (with its
                // 503 notice); writing again would throw or be silently dropped. The
                // entry guard above already covers `writableEnded`.
                if (disposed || !this.streams.has(res) || finalized.has(res))
                    return;
                const ready = { workspace_root: resolved.root, revision };
                if (contextEpoch !== null)
                    ready['context_epoch'] = contextEpoch;
                res.write(`event: ready\ndata: ${JSON.stringify(ready)}\n\n`);
            },
        }), 'novel-domain: invalidation stream');
        ctx.effect(() => register({
            kind: 'exact',
            path: WORKSPACE_DIR_ROUTE,
            handler: async (req, res) => {
                if (req.method !== 'POST' || headerValue(req, 'x-openwrite-studio') !== '1') {
                    sendJson(res, 405, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' });
                    return;
                }
                try {
                    const raw = await readBody(req);
                    if (raw.byteLength > 8 * 1024) {
                        sendJson(res, 413, { error: 'Request too large', code: 'PAYLOAD_TOO_LARGE' });
                        return;
                    }
                    const payload = JSON.parse(raw.toString('utf8'));
                    const rawBase = typeof payload['basePath'] === 'string' ? payload['basePath'].trim() : '';
                    if (rawBase === '' || !isAbsolute(rawBase) || rawBase.split(/[\\/]/).includes('..')) {
                        sendJson(res, 400, { error: 'basePath must be an existing absolute directory without .. segments', code: 'WORKSPACE_ROOT_INVALID' });
                        return;
                    }
                    let canonicalBase;
                    try {
                        canonicalBase = realpathSync(rawBase);
                        if (!statSync(canonicalBase).isDirectory()) {
                            sendJson(res, 400, { error: 'basePath must be an existing directory', code: 'WORKSPACE_ROOT_INVALID' });
                            return;
                        }
                    }
                    catch {
                        sendJson(res, 400, { error: 'basePath does not exist or is not accessible', code: 'WORKSPACE_ROOT_INVALID' });
                        return;
                    }
                    if (isFrameworkDirectory(canonicalBase)) {
                        sendJson(res, 403, { error: 'OpenWrite framework repository cannot store private novels', code: 'WORKSPACE_FRAMEWORK_ROOT' });
                        return;
                    }
                    const rawPlatform = typeof payload['platform'] === 'string' ? payload['platform'].trim() : '';
                    const platform = rawPlatform === '' ? '' : validateDirectorySegment(rawPlatform, 'platform', 64);
                    const directoryName = validateDirectorySegment(payload['directoryName'], 'directoryName', 80);
                    const segments = platform === '' ? [directoryName] : [platform, directoryName];
                    const target = resolve(canonicalBase, ...segments);
                    const basePrefix = canonicalBase.endsWith(sep) ? canonicalBase : canonicalBase + sep;
                    if (!target.startsWith(basePrefix)) {
                        sendJson(res, 400, { error: 'Target directory escapes selected base path', code: 'WORKSPACE_ROOT_INVALID' });
                        return;
                    }
                    if (existsSync(target)) {
                        if (!statSync(target).isDirectory()) {
                            sendJson(res, 400, { error: 'Target path exists and is not a directory', code: 'WORKSPACE_ROOT_INVALID' });
                            return;
                        }
                        if (existsSync(join(target, 'novel_config.yaml'))) {
                            sendJson(res, 409, { error: 'Target directory already contains an OpenWrite project', code: 'PROJECT_ALREADY_EXISTS' });
                            return;
                        }
                    }
                    await mkdir(target, { recursive: true });
                    const canonicalTarget = realpathSync(target);
                    sendJson(res, 200, { path: canonicalTarget, platform, directoryName });
                }
                catch (error) {
                    if (error instanceof StudioError) {
                        sendJson(res, error.status || 400, { error: error.message, code: error.code });
                        return;
                    }
                    sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid workspace directory request', code: 'INVALID_INPUT' });
                }
            },
        }), 'novel-domain: workspace directory helper');
    }
    createProxyHandler(lifetime, responses) {
        return async (req, res) => {
            if (lifetime.aborted) {
                sendJson(res, 503, { error: 'OpenWrite 已停止' });
                return;
            }
            const sub = (req.url ?? '').slice(API_PROXY_ROUTE.length);
            if (sub === '' || !sub.startsWith('/')) {
                sendJson(res, 404, { error: 'novel-domain proxy: missing API path' });
                return;
            }
            // Every browser request carries only a workspace_id; the trusted host
            // registry resolves it to the canonical root (contract §2.2).
            const method = req.method ?? 'GET';
            const pathPart = sub.split('?')[0]?.slice(1) ?? '';
            const isWrite = method === 'POST' || method === 'PUT';
            // A global path (the model library) is answered without a workspace:
            // its payload lives outside every project, and the settings dialog has
            // no workspace bound to send.
            const isGlobal = GLOBAL_PATHS.has(pathPart);
            const resolved = isGlobal
                ? { root: '', id: '' }
                : this.resolveBrowserWorkspace(headerValue(req, 'x-dsh-workspace-id'));
            if ('rejection' in resolved) {
                NovelDomainService.sendRejection(res, resolved.rejection);
                return;
            }
            // A global path is answered without a workspace: its payload lives
            // outside every project. The view that asked is still a view, though —
            // its own workspace has to learn that the model library moved. The
            // upstream call stays workspace-free; only the invalidation follows the
            // requester, and a request that named no workspace stays global.
            const mutationRoot = isGlobal
                ? this.viewerRoot(headerValue(req, 'x-dsh-workspace-id'))
                : resolved.root;
            if (!isWrite && method !== 'GET' && method !== 'HEAD') {
                sendJson(res, 405, { error: 'novel-domain proxy allows only GET/HEAD and allowlisted writes' });
                return;
            }
            if (isWrite && !WRITABLE_PATHS.has(pathPart) && !WRITABLE_PATH_RE.test(pathPart)) {
                sendJson(res, 405, { error: `novel-domain proxy: write path "${pathPart}" is not allowlisted` });
                return;
            }
            responses.add(res);
            try {
                const headers = {
                    accept: 'application/json',
                    // Studio's Python HTTP/1.0 server closes sockets after every response;
                    // disable keep-alive reuse so Node's pool never writes onto a closing socket (#190).
                    connection: 'close',
                    // A global path carries no workspace identity at all: the Core reads
                    // a blank root header as "legacy mode" and serves the request from
                    // the root app, whose model library is the user's global one.
                    ...(isGlobal ? {} : { ...workspaceRootHeaders(resolved.root, true), 'x-openwrite-workspace-id': resolved.id }),
                };
                const sessionId = headerValue(req, 'x-dsh-session-id');
                if (sessionId !== undefined)
                    headers['x-openwrite-session-id'] = sessionId;
                let body;
                if (isWrite) {
                    body = await readBody(req);
                    headers['content-type'] = 'application/json';
                    headers['x-openwrite-studio'] = '1';
                }
                const connection = await this.connect?.();
                if (connection?.token)
                    headers['authorization'] = `Bearer ${connection.token}`;
                const target = new URL(`/api${sub}`, connection?.baseUrl ?? this.baseUrl);
                const fetchOnce = () => fetch(target, {
                    method,
                    headers,
                    ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
                    signal: AbortSignal.any([lifetime, AbortSignal.timeout(PROXY_TIMEOUT_MS)]),
                });
                let upstream;
                try {
                    upstream = await fetchOnce();
                }
                catch (error) {
                    // Only retry strictly idempotent reads on a transient loopback reset.
                    if (!isWrite && !lifetime.aborted && isTransientSocketReset(error)) {
                        upstream = await fetchOnce();
                    }
                    else {
                        throw error;
                    }
                }
                if (lifetime.aborted)
                    return;
                const actualRoot = upstream.headers.get('X-OpenWrite-Project-Path');
                // A global path asked for no project, so the root the upstream reports
                // is the only one it can have: comparing it against an empty request
                // root would reject every answer.
                if (!isGlobal && upstream.ok && actualRoot && !workspaceRootsEqual(decodeURIComponent(actualRoot), resolved.root)) {
                    await upstream.body?.cancel();
                    sendJson(res, 409, { error: 'Connected workspace differs from requested project', code: 'WORKSPACE_CONTEXT_MISMATCH', details: { requested_path: resolved.root, project_path: decodeURIComponent(actualRoot) } });
                    return;
                }
                // Bound the buffer: an export or project archive is read fully into
                // memory, and `content-length` is computed from it afterwards.
                const declaredLength = Number(upstream.headers.get('content-length') ?? '');
                if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_DOWNLOAD_BYTES) {
                    await upstream.body?.cancel();
                    sendJson(res, 502, { error: 'The download is too large to proxy', code: 'DOWNLOAD_TOO_LARGE', details: { limit: MAX_PROXY_DOWNLOAD_BYTES } });
                    return;
                }
                const upstreamBytes = Buffer.from(await upstream.arrayBuffer());
                if (upstreamBytes.byteLength > MAX_PROXY_DOWNLOAD_BYTES) {
                    sendJson(res, 502, { error: 'The download is too large to proxy', code: 'DOWNLOAD_TOO_LARGE', details: { limit: MAX_PROXY_DOWNLOAD_BYTES } });
                    return;
                }
                const bytes = compactTaskList(upstreamBytes, pathPart, method);
                const responseHeaders = {
                    'content-type': upstream.headers.get('content-type') ?? 'application/json',
                    'cache-control': 'no-cache',
                    'content-length': String(bytes.length),
                };
                const disposition = upstream.headers.get('content-disposition');
                const instanceId = upstream.headers.get('X-OpenWrite-Instance-Id');
                if (instanceId)
                    responseHeaders['X-OpenWrite-Instance-Id'] = instanceId;
                if (actualRoot)
                    responseHeaders['X-OpenWrite-Project-Path'] = actualRoot;
                if (disposition !== null)
                    responseHeaders['content-disposition'] = disposition;
                res.writeHead(upstream.status, responseHeaders);
                res.end(bytes);
                if (isWrite && upstream.ok && mutationAffectsState(pathPart, body, upstream.headers)) {
                    this.notifyMutation(`/api/${pathPart}`, { workspaceRoot: mutationRoot, workspaceId: resolved.id });
                }
            }
            catch (error) {
                // A browser that disconnects mid-upload makes readBody reject; writing a
                // response into a dead socket throws again and masks the real cause.
                if (!lifetime.aborted && !res.headersSent && res.writableEnded !== true) {
                    const failure = error;
                    if (failure.code === 'RUNTIME_PLATFORM_UNSUPPORTED') {
                        sendJson(res, 503, { error: failure.message, code: failure.code });
                    }
                    else if (failure.code === 'PAYLOAD_TOO_LARGE') {
                        sendJson(res, 413, { error: failure.message, code: failure.code });
                    }
                    else if (failure.code === 'DOWNLOAD_TOO_LARGE') {
                        sendJson(res, 502, { error: failure.message, code: failure.code });
                    }
                    else {
                        // Preserve the upstream identity: the panel maps specific codes
                        // (DOCUMENT_CONFLICT, STALE_REVISION, WORKSPACE_NOT_INITIALIZED, …)
                        // to localized, actionable messages. Collapsing them into one 502
                        // turns a recoverable conflict into an opaque failure.
                        const status = typeof failure.status === 'number' && failure.status >= 400 && failure.status < 600 ? failure.status : 502;
                        const code = typeof failure.code === 'string' && failure.code !== '' ? failure.code : 'STUDIO_UNAVAILABLE';
                        const message = status === 502 ? '写作环境暂不可用，请打开环境与诊断重试' : (failure.message ?? 'Studio request failed');
                        sendJson(res, status, { error: message, code, ...(failure.details === undefined ? {} : { details: failure.details }) });
                    }
                }
            }
            finally {
                responses.delete(res);
            }
        };
    }
}
