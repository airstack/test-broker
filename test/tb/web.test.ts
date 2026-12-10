import '../tmp-root.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createServer as netServer, type Server as NetServer } from 'node:net'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { RunsDb } from '../../src/tb/runs-db.ts'
import { logView, pageHtml, parseAddr, parseWebConfig, webHandler } from '../../src/tb/web.ts'
import { tmp } from '../harness.ts'

const TOKEN = 'a-test-token-0123456789'

/** a fake test-brokerd: answers status, boxes and logs; records every request */
function fakeDaemon(path: string, seen: object[]): Promise<NetServer> {
  const s = netServer((c) => {
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const r = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        seen.push(r)
        const send = (m: object) => c.write(`${JSON.stringify(m)}\n`)
        if (r.op === 'status') send({ t: 'status', box: { nproc: 4 }, boat: { runs: [] } })
        else if (r.op === 'boxes') send({ t: 'boxes', speed: { mode: 'log' }, boxes: [] })
        else if (r.op === 'logs' && r.run === 'tb-1') {
          send({ t: 'run', run: r.run, event: { t: 'log', shard: 'a', data: 'hello\n' } })
          send({ t: 'run', run: r.run, event: { t: 'state', shard: 'a', state: 'done', message: 'exit 0' } })
          send({ t: 'run', run: r.run, event: { t: 'done', code: 0, receipt: 'RESULT: PASS' } })
        } else if (r.op === 'logs') send({ t: 'error', error: `no run ${r.run}` })
        else send({ t: 'error', error: 'unexpected' })
      }
    })
  })
  return new Promise((resolve) => s.listen(path, () => resolve(s)))
}

async function setup() {
  const dir = tmp()
  const sock = join(dir, 'tb.sock')
  const seen: object[] = []
  const daemon = await fakeDaemon(sock, seen)
  const runsDb = join(dir, 'runs.db')
  const db = new RunsDb(runsDb)
  db.startRun({ id: 'r1', repo: 'o/a', root: '/w', suite: 'test', shape: 'whole', argsN: 0, whereRan: 'boat', boatWhy: null, startedAt: Date.now() - 60_000, cpus: 4, shards: null })
  db.close()
  const http: Server = createServer(webHandler({ token: TOKEN, socket: sock, runsDb, html: '<html>page</html>' }))
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()))
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  const close = () => {
    http.close()
    daemon.close()
  }
  return { base, seen, close }
}

test('web: /ui/ and /healthz need no token; every /api/ route does', async (t) => {
  const s = await setup()
  t.after(s.close)
  const ui = await fetch(`${s.base}/ui/`)
  assert.equal(ui.status, 200)
  assert.equal(await ui.text(), '<html>page</html>')
  assert.match(ui.headers.get('content-security-policy') ?? '', /default-src 'none'/)
  assert.equal((await fetch(`${s.base}/healthz`)).status, 200)
  const root = await fetch(`${s.base}/`, { redirect: 'manual' })
  assert.equal(root.status, 302)
  for (const p of ['/api/status', '/api/boxes', '/api/usage', '/api/log?run=tb-1', '/api/runs', '/api/run?run=r1']) {
    assert.equal((await fetch(`${s.base}${p}`)).status, 401, p)
    assert.equal((await fetch(`${s.base}${p}`, { headers: { Authorization: 'Bearer wrong-token-xxxxxxxx' } })).status, 401, p)
  }
  assert.equal(s.seen.length, 0, 'no unauthorized request reached the daemon')
})

test('web: the token works as a bridge header and as a bearer token', async (t) => {
  const s = await setup()
  t.after(s.close)
  const a = await fetch(`${s.base}/api/status`, { headers: { 'X-Bridge-Token': TOKEN } })
  assert.equal(a.status, 200)
  assert.deepEqual(await a.json(), { box: { nproc: 4 }, boat: { runs: [] }, live: { runs: [], summary: { total: 0, byKind: {}, boxes: 0, leasedCpus: null, nproc: 4, load1: null } } })
  const b = await fetch(`${s.base}/api/boxes`, { headers: { Authorization: `Bearer ${TOKEN}` } })
  assert.equal(b.status, 200)
  assert.deepEqual(await b.json(), { speed: { mode: 'log' }, boxes: [] })
})

test('web: read only: no method but GET and HEAD; only read ops reach the daemon', async (t) => {
  const s = await setup()
  t.after(s.close)
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const r = await fetch(`${s.base}/api/status`, { method, headers: { Authorization: `Bearer ${TOKEN}` } })
    assert.equal(r.status, 405, method)
  }
  const h = { Authorization: `Bearer ${TOKEN}` }
  await fetch(`${s.base}/api/status`, { headers: h })
  await fetch(`${s.base}/api/boxes`, { headers: h })
  await fetch(`${s.base}/api/log?run=tb-1`, { headers: h })
  await fetch(`${s.base}/api/cancel?run=tb-1`, { headers: h })
  assert.deepEqual(s.seen.map((r) => (r as { op: string }).op), ['status', 'boxes', 'logs'])
  assert.equal((s.seen[2] as { follow: boolean }).follow, false)
})

test('web: a run log, a missing run, a bad run id', async (t) => {
  const s = await setup()
  t.after(s.close)
  const h = { Authorization: `Bearer ${TOKEN}` }
  const r = await fetch(`${s.base}/api/log?run=tb-1`, { headers: h })
  assert.equal(r.status, 200)
  const v = await r.json()
  assert.equal(v.text, 'hello\n\n[a] done: exit 0\n')
  assert.deepEqual(v.done, { code: 0, receipt: 'RESULT: PASS' })
  assert.equal((await fetch(`${s.base}/api/log?run=tb-9`, { headers: h })).status, 404)
  assert.equal((await fetch(`${s.base}/api/log?run=${encodeURIComponent('../x y')}`, { headers: h })).status, 400)
})

test('web: usage reads runs.db; bad days and repo are refused', async (t) => {
  const s = await setup()
  t.after(s.close)
  const h = { Authorization: `Bearer ${TOKEN}` }
  const r = await fetch(`${s.base}/api/usage?days=1&runs=1`, { headers: h })
  assert.equal(r.status, 200)
  const u = await r.json()
  assert.equal(u.schema, 'test-broker-usage/2')
  assert.equal(u.runs[0].id, 'r1')
  assert.equal((await fetch(`${s.base}/api/usage?days=0`, { headers: h })).status, 400)
  assert.equal((await fetch(`${s.base}/api/usage?repo=nope`, { headers: h })).status, 400)
})

test('web: the runs table and one run read runs.db; bad queries are refused', async (t) => {
  const s = await setup()
  t.after(s.close)
  const h = { Authorization: `Bearer ${TOKEN}` }
  const r = await fetch(`${s.base}/api/runs`, { headers: h })
  assert.equal(r.status, 200)
  const u = await r.json()
  assert.deepEqual(u.runs.map((x: { id: string }) => x.id), ['r1'])
  assert.equal(u.counts.running, 1)
  assert.deepEqual(u.repos, ['o/a'])
  const one = await fetch(`${s.base}/api/run?run=r1`, { headers: h })
  assert.equal(one.status, 200)
  assert.equal((await one.json()).repo, 'o/a')
  assert.equal((await fetch(`${s.base}/api/run?run=r9`, { headers: h })).status, 404)
  for (const q of ['from=yesterday', 'from=2026-12-06&to=2026-12-01', 'sort=nope', 'result=nope', 'dir=up', 'limit=0', 'repo=nope'])
    assert.equal((await fetch(`${s.base}/api/runs?${q}`, { headers: h })).status, 400, q)
})

test('web: the daemon down is 503, not a crash', async (t) => {
  const dir = tmp()
  const http = createServer(webHandler({ token: TOKEN, socket: join(dir, 'none.sock'), runsDb: join(dir, 'none.db'), html: '' }))
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()))
  t.after(() => http.close())
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
  const h = { Authorization: `Bearer ${TOKEN}` }
  assert.equal((await fetch(`${base}/api/status`, { headers: h })).status, 503)
  assert.equal((await fetch(`${base}/api/usage`, { headers: h })).status, 404)
})

test('web: the log keeps its last 2 MB', () => {
  const big = 'x'.repeat(3 << 20)
  const v = logView('r', [{ t: 'run', run: 'r', event: { t: 'log', shard: 'a', data: `${big}END` } }])
  assert.equal(v.truncated, true)
  assert.equal(v.text.length, 2 << 20)
  assert.ok(v.text.endsWith('END'))
  assert.equal(v.done, null)
})

test('web config: listen addresses and the bridge API path', () => {
  assert.deepEqual(parseWebConfig({}), { listen: ['127.0.0.1:18100'], bridgeApi: null })
  assert.deepEqual(parseAddr('100.64.0.1:18100'), { host: '100.64.0.1', port: 18100 })
  assert.deepEqual(parseAddr('[::1]:80'), { host: '::1', port: 80 })
  assert.equal(parseAddr('nope'), null)
  assert.equal(parseAddr('h:70000'), null)
  assert.throws(() => parseWebConfig({ listen: ['bad'] }))
  assert.throws(() => parseWebConfig({ bridgeApi: '/elsewhere' }))
  assert.match(pageHtml('/v0/management/usage-server/panels/test-broker/api'), /<meta name="tb-bridge-api" content="\/v0\/management\/usage-server\/panels\/test-broker\/api">/)
  assert.doesNotMatch(pageHtml(null), /<meta name="tb-bridge-api"/)
})
