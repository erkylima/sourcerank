/**
 * E2E — Sincronia de texto bidirecional entre os dois usuários.
 *
 * Cenários:
 *  1. Entrevistador edita → candidato vê (I→C).
 *  2. Candidato edita → entrevistador vê (C→I).
 *  3. Edições simultâneas convergem (merge CRDT, sem perda/duplicação).
 *  4. Fonte da verdade: relay persiste no DB o texto final dos dois clientes.
 *
 * Verificação exclusivamente via eventos CRDT + DB (sem screenshots/base64).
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
async function waitFor(pred, timeout = 8000, step = 150) {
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

function connect(token, sessionId, challengeId, contentType, language) {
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
    ws.on('open', () => setTimeout(() => resolve({
      doc, ws,
      text: () => doc.getText('content').toString(),
      append: (s) => doc.transact(() => doc.getText('content').insert(doc.getText('content').length, s)),
      edit: (s) => doc.transact(() => {
        const t = doc.getText('content')
        t.delete(0, t.length)
        t.insert(0, s)
      }),
    }), 350))
    ws.on('error', () => resolve({ doc, ws, text: () => doc.getText('content').toString(), append: () => {}, edit: () => {} }))
  })
}

async function dbContent(sessionId, challengeId, contentType) {
  const { rows } = await pool.query(
    `SELECT content, language FROM session_challenge_content
     WHERE session_id = $1 AND challenge_id = $2 AND content_type = $3`,
    [sessionId, challengeId, contentType]
  )
  return rows[0] || null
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
  const sessionId = crypto.randomUUID()
  await pool.query(`INSERT INTO sessions (id, interviewer_id, interviewee_id, status, interviewee_accepted, current_challenge_id)
     VALUES ($1, $2, $3, 'active', true, 1)`,
    [sessionId, interviewerId, candidateId])

  const runId = crypto.randomUUID().slice(0, 6)
  const ct = `bd-${runId}`

  try {
    console.log(' Cenário 1/2 — edição sequencial bidirecional (I→C e C→I)')
    const I = await connect(interviewerToken, sessionId, 1, ct, 'python')
    const C = await connect(candidateToken, sessionId, 1, ct, 'python')

    I.edit(`I-EDIT-${runId}`)
    check('I→C: edição do entrevistador chega no candidato',
      await waitFor(() => C.text() === `I-EDIT-${runId}`, 5000))

    C.append(` + C-EDIT-${runId}`)
    check('C→I: edição do candidato chega no entrevistador',
      await waitFor(() => I.text() === `I-EDIT-${runId} + C-EDIT-${runId}`, 5000))

    console.log(' Cenário 3 — edições simultâneas convergem')
    I.append(' | I-SIMULTâneo')
    C.append(' | C-SIMULTâneo')
    const converged = await waitFor(() => I.text() === C.text() && I.text().length > 0, 5000)
    check('clientes convergem para o mesmo texto', converged,
      `I="${I.text().slice(0, 40)}" C="${C.text().slice(0, 40)}"`)
    check('ambos os marcadores presentes (merge sem perda)',
      I.text().includes('I-SIMULTâneo') && I.text().includes('C-SIMULTâneo'),
      `"${I.text().slice(0, 60)}"`)

    console.log(' Cenário 4 — persistência da fonte da verdade')
    await sleep(2000) // worker event-driven
    const row = await dbContent(sessionId, 1, ct)
    check('DB persistiu o texto final dos dois clientes',
      row && row.content === I.text(),
      row ? `db="${row.content.slice(0, 40)}" cliente="${I.text().slice(0, 40)}"` : 'sem linha')

    I.ws.close()
    C.ws.close()
  } finally {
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