/**
 * E2E REGRESSIVO — Idempotência (Redis SETNX, opção B).
 *
 *  1. Double submit (mesmo conteúdo) → MESMO execution id, 1 row no DB.
 *  2. Double evaluate (mesmo código) → cache devolve sem re-executar
 *     (2ª chamada rápida; execuções source='evaluation' não dobram).
 *
 * Verificação exclusivamente via HTTP + DB (sem base64/screenshots).
 */
import * as Y from 'yjs'
import WebSocket from 'ws'
import pg from 'pg'
import crypto from 'node:crypto'

const API = process.env.API_URL || 'http://localhost:4000'
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://sourcerank:sourcerank_dev@localhost:5432/sourcerank',
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, timeout = 20000, step = 200) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (pred()) return true
    await sleep(step)
  }
  return false
}

let pass = 0
let fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name} ${detail}`) }
}

async function login(email, password) {
  const r = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  if (!r.ok) throw new Error(`Login falhou: ${r.status}`)
  return (await r.json()).token
}

const SOLUTION = `import sys
n = int(sys.stdin.read().strip())
for i in range(1, n + 1):
    print('FizzBuzz' if i % 15 == 0 else 'Fizz' if i % 3 == 0 else 'Buzz' if i % 5 == 0 else i)`

async function connectWs(token, sessionId, challengeId, contentType, language) {
  const doc = new Y.Doc()
  const url = new URL('ws://localhost:4000/yjs')
  url.searchParams.set('sessionId', sessionId)
  url.searchParams.set('challengeId', String(challengeId))
  url.searchParams.set('contentType', contentType)
  url.searchParams.set('language', language)
  url.searchParams.set('token', token)
  const ws = new WebSocket(url.toString())
  ws.binaryType = 'arraybuffer'
  ws.onmessage = (ev) => Y.applyUpdate(doc, new Uint8Array(ev.data), 'relay')
  doc.on('update', (u, origin) => {
    if (origin !== 'relay' && ws.readyState === WebSocket.OPEN) ws.send(u)
  })
  return new Promise((resolve) => {
    ws.on('open', () => setTimeout(() => resolve({ ws, text: () => doc.getText('content').toString() }), 350))
    ws.on('error', () => resolve({ ws, text: () => '' }))
  })
}

async function main() {
  const token = await login('candidate@test.com', 'password123')
  const { rows: u } = await pool.query(`SELECT id FROM users WHERE email='candidate@test.com'`)
  const sessionId = crypto.randomUUID()
  await pool.query(
    `INSERT INTO sessions (id, interviewer_id, status) VALUES ($1,$2,'active')`,
    [sessionId, u[0].id])

  try {
    // Seed da solução no CRDT + persistência no DB (necessária para evaluate)
    const seedRes = await fetch(`${API}/crdt/seed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sessionId, challengeId: 1, contentType: 'code', language: 'python', content: SOLUTION }),
    })
    check('seed aceito', seedRes.ok && (await seedRes.json()).seeded === true, `status=${seedRes.status}`)

    const C = await connectWs(token, sessionId, 1, 'code', 'python')
    check('cliente converge', await waitFor(() => C.text() === SOLUTION, 6000))

    // Espera a persistência no DB (polling service persiste o conteúdo)
    let persisted = null
    for (let i = 0; i < 20; i++) {
      const { rows } = await pool.query(
        `SELECT content FROM session_challenge_content WHERE session_id=$1 AND challenge_id=1 AND content_type='code'`,
        [sessionId])
      if (rows.length > 0) { persisted = rows[0].content; break }
      await sleep(500)
    }
    check('conteúdo persistido no DB', persisted !== null, 'timeout 10s')

    // ---- 1. Double submit → mesmo execution id, 1 row ----
    const payload = { sessionId, challengeId: 1, language: 'python', code: SOLUTION, input: '6' }
    const sub1 = await fetch(`${API}/executions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    })
    check('submit 202', sub1.status === 202, `status=${sub1.status}`)
    const exec1 = (await sub1.json()).execution

    const sub2 = await fetch(`${API}/executions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    })
    const exec2 = (await sub2.json()).execution
    check('double submit → mesmo execution id', exec1?.id === exec2?.id,
      `${exec1?.id} vs ${exec2?.id}`)

    const { rows: execRows } = await pool.query(
      `SELECT id FROM executions WHERE session_id=$1`, [sessionId])
    check('1 row de execução (sem duplicata)', execRows.length === 1, `rows=${execRows.length}`)

    // ---- 2. Double evaluate → cache, sem re-execução ----
    const ev1T = Date.now()
    const ev1 = await fetch(`${API}/challenges/1/evaluate?sessionId=${sessionId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const ev1Ms = Date.now() - ev1T
    check('evaluate 200', ev1.ok, `status=${ev1.status}`)
    const body1 = await ev1.json()
    const cases1 = Array.isArray(body1.evaluation) ? body1.evaluation : []
    check('todos os casos passam', cases1.length > 0 && cases1.every((c) => c.passed),
      `${cases1.filter((c) => c.passed).length}/${cases1.length}`)

    const ev2T = Date.now()
    const ev2 = await fetch(`${API}/challenges/1/evaluate?sessionId=${sessionId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    const ev2Ms = Date.now() - ev2T
    check('evaluate 2º → cache', ev2.ok, `status=${ev2.status}`)
    const body2 = await ev2.json()
    check('2º evaluate devolve mesmo resultado', JSON.stringify(body1) === JSON.stringify(body2))
    check('cache mais rápido que execução real', ev2Ms < ev1Ms, `ev1=${ev1Ms}ms ev2=${ev2Ms}ms`)

    const { rows: evalExecRows } = await pool.query(
      `SELECT count(*)::int AS n FROM executions WHERE session_id=$1 AND source='evaluation'`, [sessionId])
    check('execuções de avaliação não dobram', evalExecRows[0].n === cases1.length,
      `n=${evalExecRows[0].n} casos=${cases1.length}`)

    C.ws.close()
  } finally {
    await pool.query(`DELETE FROM logs WHERE execution_id IN (SELECT id FROM executions WHERE session_id=$1)`, [sessionId])
    await pool.query(`DELETE FROM executions WHERE session_id=$1`, [sessionId])
    await pool.query(`DELETE FROM session_challenge_content WHERE session_id=$1`, [sessionId])
    await pool.query(`DELETE FROM sessions WHERE id=$1`, [sessionId])
    await pool.end()
  }

  console.log(`\n Resultado: ${pass} passaram, ${fail} falharam`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('ERRO FATAL:', e.message)
  process.exit(1)
})