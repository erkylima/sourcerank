/**
 * E2E — Desafio completo (Two Sum, challenge 2).
 *
 * Fluxo completo de um desafio resolvido:
 *  1. Candidato semeia a solução no CRDT (POST /crdt/seed) → ambos os clientes
 *     convergem para a solução (fonte da verdade).
 *  2. Worker persiste a solução no DB.
 *  3. Execução ao vivo com input do primeiro caso de teste → output esperado
 *     para os dois usuários.
 *  4. GET /challenges/2/evaluate?sessionId= → TODOS os casos passam.
 *
 * Solução: args = lista; target = último elemento; nums = resto.
 * Verificação exclusivamente via eventos socket + evaluate + DB.
 */
import * as Y from 'yjs'
import WebSocket from 'ws'
import { io } from 'socket.io-client'
import pg from 'pg'
import crypto from 'node:crypto'

const API = process.env.API_URL || 'http://localhost:4000'
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://sourcerank:sourcerank_dev@localhost:5432/sourcerank',
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, timeout = 15000, step = 200) {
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

const SOLUTION = `import json
import sys

def solution(args):
    target = args[-1]
    nums = args[:-1]
    seen = {}
    for j, n in enumerate(nums):
        if target - n in seen:
            return [seen[target - n], j]
        seen[n] = j
    return []

if __name__ == "__main__":
    args = json.loads(sys.stdin.read())
    result = solution(args)
    print(json.dumps(result, separators=(',', ':')))`

function connectWs(token, sessionId, challengeId, contentType, language) {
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
  const [interviewerToken, candidateToken] = await Promise.all([
    login('interviewer@test.com', 'password123'),
    login('candidate@test.com', 'password123'),
  ])
  const { rows: users } = await pool.query(
    `SELECT id, role FROM users WHERE email IN ('interviewer@test.com','candidate@test.com')`)
  const interviewerId = users.find((u) => u.role === 'interviewer').id
  const candidateId = users.find((u) => u.role === 'interviewee').id

  const runId = crypto.randomUUID().slice(0, 6)
  // contentType 'code' é o que o evaluate do backend procura em session_challenge_content
  const ct = 'code'
  const sessionId = crypto.randomUUID()
  await pool.query(
    `INSERT INTO sessions (id, interviewer_id, interviewee_id, status, interviewee_accepted, current_challenge_id, session_code)
     VALUES ($1, $2, $3, 'active', true, 2, $4)`,
    [sessionId, interviewerId, candidateId, sessionId.slice(0, 8).toUpperCase()]
  )

  try {
    console.log(' Cenário 1 — seed da solução + convergência de ambos os clientes')
    const seedRes = await fetch(`${API}/crdt/seed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${candidateToken}` },
      body: JSON.stringify({ sessionId, challengeId: 2, contentType: ct, language: 'python', content: SOLUTION }),
    })
    check('seed da solução aceito', seedRes.ok && (await seedRes.json()).seeded === true)

    const C = await connectWs(candidateToken, sessionId, 2, ct, 'python')
    const I = await connectWs(interviewerToken, sessionId, 2, ct, 'python')
    check('candidato converge com a solução', await waitFor(() => C.text() === SOLUTION, 6000))
    check('entrevistador converge com a solução', await waitFor(() => I.text() === SOLUTION, 6000))

    console.log(' Cenário 2 — worker persiste a solução no DB')
    await sleep(2000)
    const { rows: contentRows } = await pool.query(
      `SELECT content FROM session_challenge_content WHERE session_id = $1 AND challenge_id = 2 AND content_type = $2`,
      [sessionId, ct])
    check('DB = solução (fonte da verdade)',
      contentRows[0] && contentRows[0].content === SOLUTION,
      contentRows[0] ? `len=${contentRows[0].content.length}` : 'sem linha')

    console.log(' Cenário 3 — execução ao vivo com input do caso 1')
    const sockI = io(API, { transports: ['websocket'] })
    const sockC = io(API, { transports: ['websocket'] })
    await Promise.all([
      new Promise((res) => sockI.on('connect', res)),
      new Promise((res) => sockC.on('connect', res)),
    ])
    const subRes = await fetch(`${API}/executions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${candidateToken}` },
      body: JSON.stringify({ sessionId, challengeId: 2, language: 'python', code: SOLUTION, input: '[2, 7, 11, 15, 9]' }),
    })
    check('submissão aceita (202)', subRes.status === 202, `status=${subRes.status}`)
    const execution = (await subRes.json()).execution

    const logsI = []
    const logsC = []
    let completedI = null
    let completedC = null
    sockI.on(`execution-log-${execution.id}`, (l) => logsI.push(l))
    sockC.on(`execution-log-${execution.id}`, (l) => logsC.push(l))
    sockI.on(`execution-completed-${execution.id}`, (e) => { completedI = e })
    sockC.on(`execution-completed-${execution.id}`, (e) => { completedC = e })
    sockI.emit('join-execution', execution.id)
    sockC.emit('join-execution', execution.id)

    const done = await waitFor(() => completedI && completedC && completedI.status === 'completed', 20000)
    check('ambos receberam execution-completed', done, `I=${completedI?.status} C=${completedC?.status}`)
    const firstLine = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean)[0] ?? ''
    const outI = logsI.map((l) => l.message ?? l).join('\n')
    const outC = logsC.map((l) => l.message ?? l).join('\n')
    check('output esperado "[0,1]" para ambos',
      firstLine(outI) === '[0,1]' && firstLine(outC) === '[0,1]',
      `I="${firstLine(outI)}" C="${firstLine(outC)}"`)

    console.log(' Cenário 4 — avaliação do desafio: todos os casos passam')
    const evalRes = await fetch(`${API}/challenges/2/evaluate?sessionId=${sessionId}`, {
      headers: { Authorization: `Bearer ${candidateToken}` },
    })
    check('evaluate → 200', evalRes.ok, `status=${evalRes.status}`)
    const evalBody = await evalRes.json()
    const cases = Array.isArray(evalBody.evaluation) ? evalBody.evaluation : []
    const failed = cases.filter((c) => !c.passed)
    check('todos os casos da massa passaram',
      cases.length > 0 && cases.every((c) => c.passed),
      failed.map((c) => `input="${c.input}" esperado="${c.expected}" obtido="${c.actual}"`).join(' | ').slice(0, 300))

    sockI.disconnect()
    sockC.disconnect()
    C.ws.close()
    I.ws.close()
  } finally {
    await pool.query(`DELETE FROM logs WHERE execution_id IN (SELECT id FROM executions WHERE session_id = $1)`, [sessionId])
    await pool.query(`DELETE FROM executions WHERE session_id = $1`, [sessionId])
    await pool.query(`DELETE FROM session_challenge_content WHERE session_id = $1`, [sessionId])
    await pool.query(`DELETE FROM sessions WHERE id = $1`, [sessionId])
    await pool.end()
  }

  console.log(`\n Resultado: ${pass} passaram, ${fail} falharam`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('ERRO FATAL:', e.message)
  process.exit(1)
})