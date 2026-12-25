import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { ManagedRuntime, UnsupportedRuntimePlatformError, sanitizeDiagnostic, stopOwnedProcess, buildChildEnv } from '../lib/managed-runtime.js'
import { StudioClient } from '../lib/client.js'

test('unsupported runtime is actionable and never becomes a network error or starts installation', async t => {
  const root = await fixture(t)
  await writeFile(join(root, 'runtime-manifest.json'), JSON.stringify({ platforms: {} }))
  const runtime = new ManagedRuntime(join(root, 'runtime'), root)
  const client = new StudioClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 1000, connect: () => runtime.ensure() })
  await assert.rejects(client.getJson('/api/health'), error => {
    assert.equal(error.code, 'RUNTIME_PLATFORM_UNSUPPORTED')
    assert.equal(error.status, 503)
    assert.match(error.message, /mode: external/)
    assert.match(error.message, /File tools/)
    return true
  })
  assert.deepEqual(await readdir(root), ['runtime-manifest.json'])
  assert.equal(new UnsupportedRuntimePlatformError('android/arm64').code, 'RUNTIME_PLATFORM_UNSUPPORTED')
  await runtime.dispose()
})

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'openwrite-managed-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

for (const phase of ['error', 'cancelled', 'stopped']) {
  test(`manual retry waits for a terminal ${phase} startup to settle before returning a new connection`, async t => {
    const root = await fixture(t)
    const runtime = new ManagedRuntime(root, root)
    const stale = { baseUrl: 'http://127.0.0.1:1', token: 'old' }
    const fresh = { baseUrl: 'http://127.0.0.1:2', token: 'new' }
    runtime.state = { phase, message: 'previous child exited' }
    runtime.allowRevive = false
    runtime.pending = Promise.resolve(stale)
    runtime.verifyConnection = async connection => connection
    let starts = 0
    runtime.prepare = async () => {
      starts++
      runtime.state = { phase: 'ready', message: 'new backend' }
      runtime.connection = fresh
      return fresh
    }
    const connections = await Promise.all([runtime.ensure(), runtime.ensure()])
    assert.deepEqual(connections, [fresh, fresh])
    assert.equal(starts, 1)
    assert.equal(runtime.status().phase, 'ready')
    await runtime.dispose()
  })
}

test('manual retry can replace a rejected terminal startup', async t => {
  const root = await fixture(t)
  const runtime = new ManagedRuntime(root, root)
  runtime.state = { phase: 'error', message: 'previous startup failed' }
  runtime.pending = Promise.reject(new Error('previous startup failed'))
  runtime.prepare = async () => ({ baseUrl: 'http://127.0.0.1:2', token: 'new' })
  assert.equal((await runtime.ensure()).token, 'new')
  await runtime.dispose()
})

test('cancellation wins over a manual retry waiting for the previous startup', async t => {
  const root = await fixture(t)
  const runtime = new ManagedRuntime(root, root)
  let finish
  runtime.state = { phase: 'error', message: 'previous child exited' }
  runtime.pending = new Promise(resolve => { finish = resolve })
  let starts = 0
  runtime.prepare = async () => { starts++; return { baseUrl: 'http://127.0.0.1:2' } }
  const retried = runtime.ensure()
  const rejected = assert.rejects(retried, /cancelled/i)
  const cancelled = runtime.cancel()
  finish({ baseUrl: 'http://127.0.0.1:1', token: 'old' })
  await Promise.all([rejected, cancelled])
  assert.equal(starts, 0)
  await runtime.dispose()
})

test('cross-process installation lease waits, cancels, and can be reacquired', async t => {
  const root = await fixture(t)
  const first = new ManagedRuntime(root, root)
  const second = new ManagedRuntime(root, root)
  const unlock = await first.lock(new AbortController().signal)
  const controller = new AbortController()
  const waiting = second.lock(controller.signal)
  setTimeout(() => controller.abort(), 30)
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.equal(second.status().phase, 'waiting')
  await unlock()
  await (await second.lock(new AbortController().signal))()
})

test('untrusted local wheel fails before creating an environment; old active generation survives', async t => {
  const root = await fixture(t)
  const artifacts = join(root, 'artifacts')
  await mkdir(artifacts)
  await writeFile(join(root, 'active.json'), '{"generation":"old"}')
  await writeFile(join(artifacts, 'core.whl'), 'tampered')
  await writeFile(join(artifacts, 'runtime-manifest.json'), JSON.stringify({ platforms: { [`${process.platform}-${process.arch}`]: {} }, wheel: { file: 'core.whl', sha256: '0'.repeat(64) }, requirements: { file: 'requirements.lock', sha256: '0'.repeat(64) } }))
  const runtime = new ManagedRuntime(root, artifacts)
  await assert.rejects(runtime.ensure(), /verification failed/)
  assert.equal(runtime.status().phase, 'error')
  assert.equal(await readFile(join(root, 'active.json'), 'utf8'), '{"generation":"old"}')
  assert.equal((await readdir(root)).includes('environments'), false)
  await runtime.dispose()
  await assert.rejects(runtime.ensure(), /removed/)
})

test('interrupted downloads remove partial files; retry verifies and reuses the cache', async t => {
  const root = await fixture(t)
  const payload = Buffer.alloc(32 * 1024, 7)
  let calls = 0
  const server = createServer((_req, res) => {
    calls++
    res.writeHead(200, { 'content-length': payload.length })
    res.write(payload.subarray(0, 16))
    if (calls > 1) res.end(payload.subarray(16))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => { server.closeAllConnections(); server.close() })
  const item = { url: `http://127.0.0.1:${server.address().port}/uv.zip`, sha256: createHash('sha256').update(payload).digest('hex'), executable: 'uv' }
  const runtime = new ManagedRuntime(root, root)
  // Abort only after a partial response actually reaches the file writer.
  // A fixed 100ms timer can fire before localhost receives the first request
  // on busy Intel runners; the supposed retry then becomes request number 1.
  const controller = new AbortController()
  const rejected = assert.rejects(runtime.download(item, controller.signal), { name: 'AbortError' })
  try {
    const deadline = Date.now() + 8_000
    while (runtime.status().downloadedBytes !== 16 && Date.now() < deadline) {
      await new Promise(done => setTimeout(done, 10))
    }
    assert.equal(runtime.status().downloadedBytes, 16, 'must interrupt a real partial download')
    assert.equal(calls, 1)
  } finally { controller.abort() }
  await rejected
  assert.deepEqual(await readdir(join(root, 'cache')), [])
  const path = await runtime.download(item, new AbortController().signal)
  assert.deepEqual(await readFile(path), payload)
  assert.equal(await runtime.download(item, new AbortController().signal), path)
  assert.equal(calls, 2)
})

test('slow origins fall back to a mirror; checksums still gate the result', async t => {
  const root = await fixture(t)
  const payload = Buffer.alloc(64 * 1024, 9)
  let originCalls = 0
  const origin = createServer((_req, res) => {
    originCalls++
    res.writeHead(200, { 'content-length': payload.length })
    res.write(payload.subarray(0, 16)) // trickle, then go silent: below the slow threshold
  })
  let mirrorCalls = 0
  const mirror = createServer((_req, res) => {
    mirrorCalls++
    res.writeHead(200, { 'content-length': payload.length })
    res.end(payload)
  })
  await new Promise(done => origin.listen(0, '127.0.0.1', done))
  await new Promise(done => mirror.listen(0, '127.0.0.1', done))
  t.after(() => { origin.closeAllConnections(); origin.close(); mirror.closeAllConnections(); mirror.close() })
  const previous = {
    OPENWRITE_DOWNLOAD_SLOW_MS: process.env.OPENWRITE_DOWNLOAD_SLOW_MS,
    OPENWRITE_DOWNLOAD_MIRRORS: process.env.OPENWRITE_DOWNLOAD_MIRRORS,
  }
  process.env.OPENWRITE_DOWNLOAD_SLOW_MS = '50'
  process.env.OPENWRITE_DOWNLOAD_MIRRORS = `http://127.0.0.1:${mirror.address().port}/`
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const item = { url: `http://127.0.0.1:${origin.address().port}/uv.zip`, sha256: createHash('sha256').update(payload).digest('hex'), executable: 'uv' }
  const runtime = new ManagedRuntime(root, root)
  const path = await runtime.download(item, new AbortController().signal)
  assert.deepEqual(await readFile(path), payload)
  assert.equal(originCalls, 1)
  assert.equal(mirrorCalls, 1)
})

test('package index overrides pass the child env allowlist; credentials still do not', () => {
  const env = buildChildEnv({
    UV_DEFAULT_INDEX: 'https://pypi.tuna.tsinghua.edu.cn/simple',
    UV_INDEX_URL: 'https://mirrors.aliyun.com/pypi/simple/',
    PIP_INDEX_URL: 'https://pypi.tuna.tsinghua.edu.cn/simple',
    PIP_TRUSTED_HOST: 'pypi.tuna.tsinghua.edu.cn',
    UV_HTTP_TIMEOUT: '120',
  })
  assert.equal(env.UV_DEFAULT_INDEX, 'https://pypi.tuna.tsinghua.edu.cn/simple')
  assert.equal(env.UV_INDEX_URL, 'https://mirrors.aliyun.com/pypi/simple/')
  assert.equal(env.PIP_INDEX_URL, 'https://pypi.tuna.tsinghua.edu.cn/simple')
  assert.equal(env.PIP_TRUSTED_HOST, 'pypi.tuna.tsinghua.edu.cn')
  assert.equal(env.UV_HTTP_TIMEOUT, '120')
})

test('owned process stops and diagnostics conceal credential-bearing errors', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: process.platform !== 'win32', stdio: 'ignore' })
  await new Promise((done, reject) => { child.once('spawn', done); child.once('error', reject) })
  await stopOwnedProcess(child)
  assert.ok(child.exitCode !== null || child.signalCode !== null)
  const message = sanitizeDiagnostic('https://user:password@example.test/a?token=abc&key=def authorization: Bearer-secret api_key=xyz')
  for (const secret of ['user:password', 'abc', 'def', 'Bearer-secret', 'xyz']) assert.equal(message.includes(secret), false)
})

test('Unicode workspace headers survive HTTP byte restrictions without changing ASCII identities', async () => {
  const { workspaceRootHeaders } = await import('../lib/client.js')
  for (const path of ['/tmp/中文作品-100%', 'C:\\作者\\中文作品']) {
    const headers = new Headers(workspaceRootHeaders(path))
    assert.equal(headers.get('x-openwrite-workspace-root-encoding'), 'uri')
    assert.equal(decodeURIComponent(headers.get('x-openwrite-workspace-root')), path)
    assert.equal(new Headers(workspaceRootHeaders(path, true)).get('x-openwrite-workspace-root'), headers.get('x-openwrite-workspace-root'))
  }
  assert.deepEqual(workspaceRootHeaders('/tmp/book%20literal'), { 'X-OpenWrite-Workspace-Root': '/tmp/book%20literal' })
})

const BACKEND = `
const { createServer } = require('node:http')
const { createInterface } = require('node:readline')
const { appendFileSync } = require('node:fs')
const crash = process.env.OPENWRITE_CRASH || ''
if (crash === 'during-start') process.exit(Number(process.env.OPENWRITE_EXIT_CODE || 9))
const crashMs = Number(process.env.OPENWRITE_CRASH_MS || 0)
const log = process.env.OPENWRITE_POST_LOG
const rl = createInterface({ input: process.stdin })
rl.once('line', line => {
  const token = JSON.parse(line).token
  const server = createServer((req, res) => {
    if (log && req.method !== 'GET') appendFileSync(log, req.method + ' ' + (req.url || '') + '\\n')
    if ((req.url || '').startsWith('/api/health')) {
      if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401); res.end(); return }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ core_version: 'test-core', contract_version: 1 }))
      return
    }
    if ((req.url || '').startsWith('/api/write')) {
      if (process.env.OPENWRITE_HANG_WRITE) return
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, data: { accepted: true } }))
      return
    }
    res.writeHead(404); res.end()
  })
  server.listen(0, '127.0.0.1', () => {
    process.stdout.write(JSON.stringify({ port: server.address().port }) + '\\n')
    if (crash === 'after-ready' || crashMs) setTimeout(() => process.exit(Number(process.env.OPENWRITE_EXIT_CODE || 7)), crashMs || 60)
  })
})
`

async function prepared(t) {
  const root = await fixture(t)
  const artifacts = join(root, 'artifacts')
  await mkdir(artifacts)
  const wheel = Buffer.from('wheel')
  const requirements = Buffer.from('req')
  await writeFile(join(artifacts, 'core.whl'), wheel)
  await writeFile(join(artifacts, 'requirements.lock'), requirements)
  const manifest = {
    schema: 1, dsh: '0.1.2-rc.1', python_version: '3.12', core_version: 'test-core', contract_version: 1,
    platforms: { [`${process.platform}-${process.arch}`]: {
      uv: { url: 'http://127.0.0.1/uv', sha256: '0'.repeat(64), executable: 'uv' },
      python: { url: 'http://127.0.0.1/py', sha256: '0'.repeat(64), executable: 'python' },
    } },
    wheel: { file: 'core.whl', sha256: createHash('sha256').update(wheel).digest('hex') },
    requirements: { file: 'requirements.lock', sha256: createHash('sha256').update(requirements).digest('hex') },
  }
  await writeFile(join(artifacts, 'runtime-manifest.json'), JSON.stringify(manifest))
  const parsed = JSON.parse(await readFile(join(artifacts, 'runtime-manifest.json'), 'utf8'))
  const generation = createHash('sha256').update(JSON.stringify(parsed)).digest('hex').slice(0, 24)
  const envDir = join(root, 'environments', generation)
  await mkdir(join(envDir, process.platform === 'win32' ? 'Scripts' : 'bin'), { recursive: true })
  await writeFile(join(envDir, '.complete'), generation)
  await writeFile(join(envDir, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), '')
  return { root, artifacts }
}

function backendSpawn(t, extraEnv = {}, recorded = []) {
  const spawnFn = (command, args, options) => {
    recorded.push({ command, args: [...args], env: { ...(options.env ?? {}) } })
    if (args.includes('tools.managed_runtime')) {
      return spawn(process.execPath, ['-e', BACKEND], {
        ...options,
        env: { ...options.env, ...extraEnv() },
      })
    }
    return spawn(command, args, options)
  }
  return spawnFn
}

async function waitPhase(runtime, phase, timeout = 8_000) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (runtime.status().phase === phase) return runtime.status()
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error(`timed out waiting for ${phase}, last ${JSON.stringify(runtime.status())}`)
}

function trackUnhandled(t) {
  const seen = []
  const on = reason => { seen.push(reason) }
  process.on('unhandledRejection', on)
  t.after(() => process.removeListener('unhandledRejection', on))
  return seen
}

function abortableDelay(ms, value, options) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    }
    if (options?.signal?.aborted) { abort(); return }
    const timer = setTimeout(() => resolve(value), ms)
    options?.signal?.addEventListener('abort', () => { clearTimeout(timer); abort() }, { once: true })
  })
}

test('child env allowlist drops provider keys and keeps proxy/cert/OS start vars', () => {
  const env = buildChildEnv({
    OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'ant-test', LLM_API_KEY: 'llm-test',
    PATH: '/bin', HTTP_PROXY: 'http://proxy.example:8080', SSL_CERT_FILE: '/certs/ca.pem',
    HOME: '/home/author', SYSTEMROOT: 'C:\\\\Windows',
  }, { PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', UV_CACHE_DIR: '/tmp/uv' })
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LLM_API_KEY']) assert.equal(env[key], undefined)
  assert.equal(env.PATH, '/bin')
  assert.equal(env.HTTP_PROXY, 'http://proxy.example:8080')
  assert.equal(env.SSL_CERT_FILE, '/certs/ca.pem')
  assert.equal(env.PYTHONUTF8, '1')
  assert.equal(env.PYTHONNOUSERSITE, '1')
  assert.equal(env.UV_CACHE_DIR, '/tmp/uv')
})

test('no_proxy values are sanitized: bracketed IPv6 literals break httpx client construction', () => {
  // DSH's loopback bypass appends "[::1]" for undici; httpx parses each entry
  // as host:port and throws InvalidURL before any request leaves the process.
  const env = buildChildEnv({
    NO_PROXY: '192.168.2.88,.local,localhost,127.0.0.1,::1,[::1]',
    no_proxy: 'localhost, [::1] ,internal.example,,',
  })
  assert.equal(env.NO_PROXY, '192.168.2.88,.local,localhost,127.0.0.1,::1')
  assert.equal(env.no_proxy, 'localhost,internal.example')
  // Entries without brackets are untouched; non-no_proxy vars are not rewritten.
  const passthrough = buildChildEnv({ NO_PROXY: 'localhost,::1', HTTPS_PROXY: 'http://127.0.0.1:7897' })
  assert.equal(passthrough.NO_PROXY, 'localhost,::1')
  assert.equal(passthrough.HTTPS_PROXY, 'http://127.0.0.1:7897')
})

test('ready managed child auto-restarts with backoff; cap leaves a retryable error', async t => {
  const previous = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    LLM_API_KEY: process.env.LLM_API_KEY,
  }
  Object.assign(process.env, { OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'ant-test', LLM_API_KEY: 'llm-test' })
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const { root, artifacts } = await prepared(t)
  const recorded = []
  const delays = []
  const crash = { value: '' }
  const recoverySnapshots = []
  const spawnBackend = backendSpawn(t, () => ({ OPENWRITE_CRASH: crash.value, OPENWRITE_EXIT_CODE: '7' }), recorded)
  const runtime = new ManagedRuntime(root, artifacts, {
    spawn: (...args) => {
      if (crash.value && args[1].includes('tools.managed_runtime')) recoverySnapshots.push(runtime.status())
      return spawnBackend(...args)
    },
    delay: async (ms, value, options) => {
      delays.push(ms)
      if (options?.signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }
      return value
    },
    restartLimit: 2,
    backoffMs: [11, 22],
  })
  t.after(() => runtime.dispose())
  const first = await runtime.ensure()
  assert.equal(runtime.status().phase, 'ready')
  assert.ok(first.token)
  assert.equal((await fetch(first.baseUrl + '/api/health')).status, 401)
  const backendSpawns = () => recorded.filter(item => item.args.includes('tools.managed_runtime'))
  assert.equal(backendSpawns()[0].env.OPENAI_API_KEY, undefined)
  assert.equal(backendSpawns()[0].env.ANTHROPIC_API_KEY, undefined)
  assert.equal(backendSpawns()[0].env.LLM_API_KEY, undefined)
  assert.equal(backendSpawns()[0].env.PYTHONUTF8, '1')
  crash.value = 'after-ready'
  await stopOwnedProcess(runtime.child)
  const recovering = await waitPhase(runtime, 'recovering')
  assert.match(recovering.message, /recovering/i)
  assert.match(recovering.error ?? '', /exit 7|signal/)
  const recovered = await waitPhase(runtime, 'ready')
  assert.match(recovered.message, /explicit retry/)
  assert.doesNotMatch(recovered.message, /(?:writing|review) tasks? (?:were |was )?(?:recovered|resumed)/i)
  assert.ok(delays.includes(11) || delays.includes(22))
  await waitPhase(runtime, 'error', 12_000)
  assert.equal(recoverySnapshots.length, 2)
  assert.ok(recoverySnapshots.every(state => state.phase === 'recovering' && /exit 7|signal/.test(state.error ?? '')))
  assert.match(runtime.status().message, /Retry manually/)
  assert.match(runtime.status().error ?? '', /exit 7|signal/)
  crash.value = ''
  const retried = await runtime.ensure()
  assert.equal(runtime.status().phase, 'ready')
  assert.equal(runtime.status().error, undefined)
  assert.equal((await fetch(retried.baseUrl + '/api/health', { headers: { Authorization: 'Bearer ' + retried.token } })).status, 200)
  await runtime.dispose()
  assert.equal(runtime.status().phase, 'uninstalled')
  assert.equal(runtime.child, undefined)
})

test('cancel, dispose and a stale child exit do not revive or clobber a newer connection', async t => {
  const { root, artifacts } = await prepared(t)
  const recorded = []
  const runtime = new ManagedRuntime(root, artifacts, {
    spawn: backendSpawn(t, () => ({}), recorded),
    delay: async (ms, value, options) => {
      if (options?.signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }
      return value
    },
    restartLimit: 3,
    backoffMs: [5, 5, 5],
  })
  t.after(() => runtime.dispose())
  const a = await runtime.ensure()
  const childA = runtime.child
  await runtime.cancel()
  await stopOwnedProcess(childA)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.notEqual(runtime.status().phase, 'recovering')
  assert.notEqual(runtime.status().phase, 'ready')
  const b = await runtime.ensure()
  assert.equal(runtime.status().phase, 'ready')
  const spawnsBeforeDispose = recorded.filter(item => item.args.includes('tools.managed_runtime')).length
  await runtime.dispose()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(recorded.filter(item => item.args.includes('tools.managed_runtime')).length, spawnsBeforeDispose)
  await assert.rejects(runtime.ensure(), /removed/)
  assert.notEqual(a.baseUrl, b.baseUrl)
})

test('concurrent ensure starts one process; an old exit leaves the new connection', async t => {
  const { root, artifacts } = await prepared(t)
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('/api/health')) {
      return new Response(JSON.stringify({ core_version: 'test-core', contract_version: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  })
  let port = 18080
  const children = []
  const spawnFn = () => {
    const child = new EventEmitter()
    const current = port++
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1, null) }
    child.stdin.once('data', () => child.stdout.write(JSON.stringify({ port: current }) + '\n'))
    children.push(child)
    return child
  }
  const runtime = new ManagedRuntime(root, artifacts, { spawn: spawnFn, delay: async () => undefined, restartLimit: 3, backoffMs: [1] })
  const [one, two] = await Promise.all([runtime.ensure(), runtime.ensure()])
  assert.equal(one.baseUrl, two.baseUrl)
  assert.equal(children.length, 1)
  runtime.connection = undefined
  const next = await runtime.ensure()
  assert.equal(children.length, 2)
  assert.notEqual(next.baseUrl, one.baseUrl)
  children[0].emit('exit', 1, null)
  assert.equal(runtime.status().phase, 'ready')
  assert.equal((await runtime.ensure()).baseUrl, next.baseUrl)
  await runtime.dispose()
})

test('cached connection is health-probed; a zombie backend is torn down and recovered', async t => {
  const { root, artifacts } = await prepared(t)
  let healthy = true
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('/api/health')) {
      // Only the first backend turns zombie; the replacement must come up healthy.
      if (!healthy && String(url).includes(':19090')) {
        return new Response(JSON.stringify({ error: 'zombie' }), { status: 502 })
      }
      return new Response(JSON.stringify({ core_version: 'test-core', contract_version: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  })
  let port = 19090
  const children = []
  const spawnFn = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1, null) }
    child.stdin.once('data', () => child.stdout.write(JSON.stringify({ port: port++ }) + '\n'))
    children.push(child)
    return child
  }
  const runtime = new ManagedRuntime(root, artifacts, { spawn: spawnFn, delay: async () => undefined, restartLimit: 3, backoffMs: [1] })
  t.after(() => runtime.dispose())
  const first = await runtime.ensure()
  assert.equal(runtime.status().phase, 'ready')
  assert.equal(children.length, 1)
  // Healthy connection is handed out as-is, without spawning anything new.
  assert.equal((await runtime.ensure()).baseUrl, first.baseUrl)
  assert.equal(children.length, 1)
  // Process alive but no longer serving: probe fails, backend is replaced.
  healthy = false
  const second = await runtime.ensure()
  assert.equal(children.length, 2)
  assert.notEqual(second.baseUrl, first.baseUrl)
  assert.equal(runtime.status().phase, 'ready')
  // ... and the recovered connection is usable again.
  healthy = true
  assert.equal((await runtime.ensure()).baseUrl, second.baseUrl)
  assert.equal(children.length, 2)
})

test('backend stderr is mirrored to state/logs/backend.log for postmortem diagnosis', async t => {
  const { root, artifacts } = await prepared(t)
  t.mock.method(globalThis, 'fetch', async url => String(url).includes('/api/health')
    ? new Response(JSON.stringify({ core_version: 'test-core', contract_version: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
    : new Response('{}', { status: 404 }))
  const spawnFn = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1, null) }
    child.stdin.once('data', () => child.stdout.write(JSON.stringify({ port: 19191 }) + '\n'))
    return child
  }
  const runtime = new ManagedRuntime(root, artifacts, { spawn: spawnFn, delay: async () => undefined, restartLimit: 3, backoffMs: [1] })
  t.after(() => runtime.dispose())
  await runtime.ensure()
  assert.equal(runtime.status().phase, 'ready')
  const current = runtime.child
  current.stderr.write('embedding probe thread stuck in import numpy\n')
  // The debounced writer flushes within a few hundred milliseconds.
  await new Promise(resolve => setTimeout(resolve, 400))
  const log = await readFile(join(root, 'state', 'logs', 'backend.log'), 'utf8')
  assert.match(log, /embedding probe thread stuck in import numpy/)
})

test('in-flight generate is not replayed when the managed child is recovered', { timeout: 15_000 }, async t => {
  const { root, artifacts } = await prepared(t)
  const log = join(root, 'posts.log')
  await writeFile(log, '')
  const runtime = new ManagedRuntime(root, artifacts, {
    spawn: backendSpawn(t, () => ({ OPENWRITE_POST_LOG: log, OPENWRITE_HANG_WRITE: '1' }), []),
    delay: async (ms, value, options) => {
      if (options?.signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }
      return value
    },
    backoffMs: [5],
    restartLimit: 3,
  })
  const controller = new AbortController()
  try {
    const connection = await runtime.ensure()
    const hung = fetch(connection.baseUrl + '/api/write', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + connection.token, 'content-type': 'application/json' },
      body: JSON.stringify({ chapter_id: 'ch_1' }),
      signal: controller.signal,
    })
    const hungFailure = hung.then(() => { throw new Error('in-flight write completed after backend crash') }, error => error)
    // Observe receipt before interruption, including on slower Windows runs.
    const deadline = Date.now() + 5000
    while (!(await readFile(log, 'utf8')).includes('POST /api/write')) {
      assert.ok(Date.now() < deadline, 'backend did not receive the write request')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    await stopOwnedProcess(runtime.child)
    await waitPhase(runtime, 'ready')
    assert.ok(await hungFailure)
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).length, 1)
    assert.match(runtime.status().message, /in-progress writing and review tasks require an explicit retry/)
    assert.doesNotMatch(runtime.status().message, /(?:writing|review) tasks? (?:were |was )?(?:recovered|resumed)/i)
  } finally {
    // TestContext after hooks run in registration order: fixture(t) registered
    // directory removal first. Stop the backend before those hooks, because
    // Windows cannot remove its still-open working directory.
    controller.abort()
    await runtime.dispose()
  }
})

test('recovery start failures retry up to the cap without an unhandled rejection', async t => {
  const seen = trackUnhandled(t)
  const { root, artifacts } = await prepared(t)
  const recorded = []
  let backendStarts = 0
  const runtime = new ManagedRuntime(root, artifacts, {
    spawn: backendSpawn(t, () => {
      backendStarts += 1
      // First process stays up. The next two recovery starts fail; later ones succeed until the cap test.
      if (backendStarts === 2 || backendStarts === 3 || backendStarts >= 5) {
        return { OPENWRITE_CRASH: 'during-start', OPENWRITE_EXIT_CODE: '9' }
      }
      return {}
    }, recorded),
    delay: async (ms, value, options) => {
      if (options?.signal?.aborted) { const error = new Error('aborted'); error.name = 'AbortError'; throw error }
      return value
    },
    restartLimit: 4,
    backoffMs: [5, 5, 5, 5],
  })
  t.after(() => runtime.dispose())
  await runtime.ensure()
  assert.equal(backendStarts, 1)
  await stopOwnedProcess(runtime.child)
  await waitPhase(runtime, 'ready')
  assert.ok(backendStarts >= 4, `recovery must retry failed starts, got ${backendStarts} spawns`)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(seen.length, 0, `unhandledRejection would take down dsh: ${seen.map(String).join('; ')}`)

  await stopOwnedProcess(runtime.child)
  await waitPhase(runtime, 'error')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(seen.length, 0)
  assert.match(runtime.status().message, /Retry manually/)
  assert.equal(runtime.status().phase, 'error')
})

test('cancel and dispose during recovery wait do not reject unhandled or start a backend', async t => {
  const seen = trackUnhandled(t)
  const { root, artifacts } = await prepared(t)
  const recorded = []
  const runtime = new ManagedRuntime(root, artifacts, {
    spawn: backendSpawn(t, () => ({}), recorded),
    delay: abortableDelay,
    restartLimit: 5,
    backoffMs: [30_000],
  })
  t.after(() => runtime.dispose())
  await runtime.ensure()
  const afterReady = recorded.filter(item => item.args.includes('tools.managed_runtime')).length
  await stopOwnedProcess(runtime.child)
  await waitPhase(runtime, 'recovering')
  assert.equal(recorded.filter(item => item.args.includes('tools.managed_runtime')).length, afterReady)
  await runtime.cancel()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(runtime.status().phase, 'cancelled')
  assert.equal(recorded.filter(item => item.args.includes('tools.managed_runtime')).length, afterReady)
  assert.equal(seen.length, 0, `cancel leaked unhandledRejection: ${seen.map(String).join('; ')}`)

  const second = new ManagedRuntime(root, artifacts, {
    spawn: backendSpawn(t, () => ({}), recorded),
    delay: abortableDelay,
    restartLimit: 5,
    backoffMs: [30_000],
  })
  t.after(() => second.dispose())
  await second.ensure()
  const beforeDispose = recorded.filter(item => item.args.includes('tools.managed_runtime')).length
  await stopOwnedProcess(second.child)
  await waitPhase(second, 'recovering')
  await second.dispose()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(second.status().phase, 'uninstalled')
  assert.equal(recorded.filter(item => item.args.includes('tools.managed_runtime')).length, beforeDispose)
  assert.equal(seen.length, 0, `dispose leaked unhandledRejection: ${seen.map(String).join('; ')}`)
})


test('a request that exceeds the deadline is reported as REQUEST_TIMEOUT, not NETWORK_ERROR', async () => {
  // The distinction matters: a caller that retries NETWORK_ERROR will hammer a
  // hung backend forever, while REQUEST_TIMEOUT is the signal to give up or
  // widen the budget. Both used to be reported as the same code.
  let seen = 0
  const server = createServer((request, response) => {
    seen += 1
    // Never answer: the client's deadline must fire first.
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const client = new StudioClient({ baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 150 })
    await assert.rejects(client.getJson('/api/health'), error => {
      assert.equal(error.code, 'REQUEST_TIMEOUT', 'a deadline overrun must be distinguishable')
      return true
    })
    assert.equal(seen, 1)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('a connection refused is reported as NETWORK_ERROR, not REQUEST_TIMEOUT', async () => {
  // The other half of the same distinction: nothing is listening, so this must
  // not be mistaken for a deadline overrun.
  const client = new StudioClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 5000 })
  await assert.rejects(client.getJson('/api/health'), error => {
    assert.equal(error.code, 'NETWORK_ERROR', 'a refused connection must not look like a timeout')
    return true
  })
})

test('the startup handshake hands the host relay to the backend', async t => {
  const { root, artifacts } = await prepared(t)
  let handshake = null
  const spawnFn = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1, null) }
    child.stdin.once('data', chunk => {
      handshake = JSON.parse(String(chunk))
      child.stdout.write(JSON.stringify({ port: 18099 }) + '\n')
    })
    return child
  }
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('/api/health')) {
      return new Response(JSON.stringify({ core_version: 'test-core', contract_version: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  })
  const runtime = new ManagedRuntime(root, artifacts, {
    spawn: spawnFn,
    delay: async () => undefined,
    restartLimit: 1,
    backoffMs: [1],
    hostLlm: async () => ({ url: 'http://127.0.0.1:45999/v1', token: 'relay-token' }),
    hostWeb: async () => ({ url: 'http://127.0.0.1:45998', token: 'web-token' }),
  })
  await runtime.ensure()
  // The relay travels over the private stdio handshake, never the environment.
  assert.equal(handshake.host_llm.url, 'http://127.0.0.1:45999/v1')
  assert.equal(handshake.host_llm.token, 'relay-token')
  assert.equal(handshake.host_web.url, 'http://127.0.0.1:45998')
  assert.equal(handshake.host_web.token, 'web-token')
  await runtime.dispose()
})

test('a relay that cannot be resolved leaves the backend usable', async t => {
  const { root, artifacts } = await prepared(t)
  let handshake = null
  const spawnFn = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1, null) }
    child.stdin.once('data', chunk => {
      handshake = JSON.parse(String(chunk))
      child.stdout.write(JSON.stringify({ port: 18098 }) + '\n')
    })
    return child
  }
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('/api/health')) {
      return new Response(JSON.stringify({ core_version: 'test-core', contract_version: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  })
  const runtime = new ManagedRuntime(root, artifacts, {
    spawn: spawnFn,
    delay: async () => undefined,
    restartLimit: 1,
    backoffMs: [1],
    hostLlm: async () => { throw new Error('the host has no model relay') },
  })
  const connection = await runtime.ensure()
  // No relay is not a startup failure: the backend still runs, it just offers
  // no host models.
  assert.equal(handshake.host_llm, undefined)
  assert.ok(connection.baseUrl)
  await runtime.dispose()
})

test('StudioClient sends Connection: close and retries only idempotent GET on transient ECONNRESET (#190)', async t => {
  let getAttempts = 0
  let postAttempts = 0
  const seenHeaders = []
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    seenHeaders.push(init.headers)
    if (String(url).endsWith('/api/read')) {
      getAttempts += 1
      if (getAttempts === 1) {
        const err = new TypeError('fetch failed')
        err.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
        throw err
      }
      return new Response(JSON.stringify({ ok: true, data: { recovered: true } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    postAttempts += 1
    const err = new TypeError('fetch failed')
    err.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    throw err
  })
  const client = new StudioClient({ baseUrl: 'http://127.0.0.1:4567', timeoutMs: 5_000 })
  assert.deepEqual(await client.getJson('/api/read'), { recovered: true })
  assert.equal(getAttempts, 2)
  assert.equal(seenHeaders[0].Connection, 'close')
  await assert.rejects(client.postJson('/api/write', { chapter_id: 'ch_001' }), error => error.code === 'NETWORK_ERROR')
  assert.equal(postAttempts, 1, 'non-idempotent POST must never auto-retry on ECONNRESET')
})

test('probeLiveness retries once on transient ECONNRESET without killing a live backend (#190)', async t => {
  const { root, artifacts } = await prepared(t)
  let healthCalls = 0
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    if (String(url).includes('/api/health')) {
      healthCalls += 1
      assert.equal(init.headers.Connection, 'close')
      if (healthCalls === 2) {
        const err = new TypeError('fetch failed')
        err.cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
        throw err
      }
      return new Response(JSON.stringify({ core_version: 'test-core', contract_version: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{}', { status: 404 })
  })
  const children = []
  const spawnFn = (_cmd, _args, options) => {
    assert.equal(options.env.OPENWRITE_STUDIO_CONFIG_DIR, join(root, 'state', 'config'))
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1, null) }
    child.stdin.once('data', () => child.stdout.write(JSON.stringify({ port: 19292 }) + '\n'))
    children.push(child)
    return child
  }
  const runtime = new ManagedRuntime(root, artifacts, { spawn: spawnFn, delay: async () => undefined, restartLimit: 2, backoffMs: [1] })
  t.after(() => runtime.dispose())
  const first = await runtime.ensure()
  assert.equal(children.length, 1)
  // Second ensure hits transient ECONNRESET on healthCalls===2, retries on healthCalls===3, and preserves the live child.
  const second = await runtime.ensure()
  assert.equal(second.baseUrl, first.baseUrl)
  assert.equal(children.length, 1, 'transient reset on /api/health must not kill and respawn the backend')
  assert.equal(healthCalls, 3)
})

test('bridge supports dsh 0.3/0.4 auth=required + peer and 0.4 workspace environments.mainDirectory (#194)', async t => {
  const { Context, Service } = await import('@deepseek-ai/cordis')
  const bridge = await import('../lib/index.js')
  const wsDir = await fixture(t)
  const routes = []
  class WebServerStub extends Service {
    constructor(ctx) { super(ctx, 'webServer') }
    register(route) { routes.push(route); return () => {} }
  }
  class WorkspaceRegistry04 extends Service {
    constructor(ctx) { super(ctx, 'workspaceRegistry') }
    environments = { mainDirectory: envId => envId === 'env_1' ? wsDir : undefined }
    get(id) { return id === 'ws_04' ? { id, defaultEnvironmentId: 'env_1' } : undefined }
  }
  const ctx = new Context()
  // dsh 0.3/0.4 connection has admit(), NOT requestRejection()
  ctx.provide('connection', {
    admit: ({ headers }) => headers.cookie === 'session=valid' ? { peer: { id: 'p' } } : { rejection: 401 },
  })
  await ctx.plugin(WebServerStub)
  await ctx.plugin(WorkspaceRegistry04)
  const scope = await ctx.plugin(bridge, bridge.Config({ baseUrl: 'http://127.0.0.1:4567' }))
  for (const route of routes) {
    assert.equal(route.auth, 'required', `${route.path} must declare auth=required`)
  }
  const apiRoute = routes.find(r => r.path === '/studio-panel/api')
  assert.ok(apiRoute)
  const seen = []
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    seen.push({ url: String(url), headers: init.headers })
    return new Response(JSON.stringify({ ok: true, data: { profiles: [] } }), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  const capture = () => {
    const out = { status: 0, body: '' }
    return { out, writeHead(s) { out.status = s }, write() {}, end(b) { if (b !== undefined) out.body = Buffer.from(b).toString('utf8') } }
  }
  // 1) Admitted peer on global model/profiles route (the exact #194 repro!)
  const r1 = capture()
  await apiRoute.handler({ method: 'GET', url: '/studio-panel/api/model/profiles', headers: {} }, r1, { id: 'peer-03' })
  assert.equal(r1.out.status, 200)
  assert.equal(seen[0].headers.connection, 'close')
  // 2) 0.4.0 workspace resolution through environments.mainDirectory
  const r2 = capture()
  await apiRoute.handler({ method: 'GET', url: '/studio-panel/api/workspace', headers: { 'x-dsh-workspace-id': 'ws_04' } }, r2, { id: 'peer-04' })
  assert.equal(r2.out.status, 200)
  assert.equal(seen[1].headers['x-openwrite-workspace-root'], wsDir)
  // 3) Unauthenticated direct call without peer rejects via connection.admit -> 401 (never throws 400!)
  const r3 = capture()
  await apiRoute.handler({ method: 'GET', url: '/studio-panel/api/model/profiles', headers: {} }, r3)
  assert.equal(r3.out.status, 401)
  await scope.dispose()
})
