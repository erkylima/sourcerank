/**
 * E2E — Mudança de linguagem.
 *
 * Cenários:
 *  1. Trocar python→javascript: conteúdo antigo vai para history; row atual
 *     passa à nova linguagem (sem histórico → conteúdo vazio/starter).
 *  2. Sincronia bidirecional na nova linguagem (A→B e B→A) via CRDT.
 *  3. Worker persiste o conteúdo da nova linguagem.
 *  4. Trocar de volta python→ conteúdo restaurado do history.
 *
 * Verificação via DB + eventos CRDT (sem screenshots/base64).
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
async function waitFor(pred, t = 8000, s = 150) { const st = Date.now(); while (Date.now() - st < t) { if (pred()) return true; await sleep(s) } return false }

let pass = 0, fail = 0
function check(name, ok, detail = '') { if (ok) { pass++; console.log(`  ✅ ${name}`) } else { fail++; console.log(`  ❌ ${name} ${detail}`) } }

async function login(email, password) {
  const r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password }) })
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
  doc.on('update', (u, o) => { if (o !== 'relay' && ws.readyState === WebSocket.OPEN) ws.send(u) })
  const client = {
    doc, ws,
    text: () => doc.getText('content').toString(),
    edit: (s) => doc.transact(() => { const t = doc.getText('content'); t.delete(0, t.length); t.insert(0, s) }),
  }
  return new Promise((res) => { ws.on('open', () => setTimeout(() => res(client), 350)); ws.on('error', () => res(client)) })
}

async function row(sessionId, challengeId, contentType, language) {
  const { rows } = await pool.query(
    `SELECT content, language FROM session_challenge_content WHERE session_id=$1 AND challenge_id=$2 AND content_type=$3 AND language=$4`,
    [sessionId, challengeId, contentType, language])
  return rows[0] || null
}
async function historyRows(sessionId, challengeId, contentType) {
  const { rows } = await pool.query(
    `SELECT language, content FROM session_challenge_content_history WHERE session_id=$1 AND challenge_id=$2 AND content_type=$3 ORDER BY updated_at`,
    [sessionId, challengeId, contentType])
  return rows
}

async function main() {
  const token = await login('candidate@test.com', 'password123')
  const { rows: u } = await pool.query(`SELECT id FROM users WHERE email='candidate@test.com'`)
  const sessionId = crypto.randomUUID()
  await pool.query(`INSERT INTO sessions (id, interviewer_id, status) VALUES ($1,$2,'active')`, [sessionId, u[0].id])
  const runId = crypto.randomUUID().slice(0, 6)
  const ct = `lc-${runId}`

  try {
    console.log(' Cenário 1 — conteúdo python → troca para javascript')
    const A = await connect(token, sessionId, 1, ct, 'python')
    A.edit('PY-CONTENT-ORIGINAL')
    check('python editado', await waitFor(() => A.text() === 'PY-CONTENT-ORIGINAL', 3000))
    await sleep(1500)
    check('DB python persistiu', (await row(sessionId, 1, ct, 'python'))?.content === 'PY-CONTENT-ORIGINAL')

    const chRes = await fetch(`${API}/session-content/${sessionId}/challenges/1/change-language`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ contentType: ct, language: 'javascript' }),
    })
    check('change-language → 200', chRes.ok, `status=${chRes.status}`)
    await sleep(500)

    const hist = await historyRows(sessionId, 1, ct)
    check('conteúdo python foi para history', hist.some((h) => h.language === 'python' && h.content === 'PY-CONTENT-ORIGINAL'))
    const jsRow = await row(sessionId, 1, ct, 'javascript')
    check('row atual passou a javascript', jsRow !== null && jsRow.language === 'javascript')

    console.log(' Cenário 2 — sincronia bidirecional na linguagem nova')
    // Após a troca, o frontend reconecta na chave da nova linguagem
    A.ws.close()
    const A2 = await connect(token, sessionId, 1, ct, 'javascript')
    const B = await connect(token, sessionId, 1, ct, 'javascript')
    A2.edit('JS-EDIT-A')
    check('A→B: edição de A chega em B', await waitFor(() => B.text() === 'JS-EDIT-A', 5000))
    B.edit('JS-EDIT-B')
    check('B→A: edição de B chega em A', await waitFor(() => A2.text() === 'JS-EDIT-B', 5000))
    A2.ws.close()

    console.log(' Cenário 3 — worker persiste linguagem nova')
    await sleep(2000)
    const jsPersisted = await row(sessionId, 1, ct, 'javascript')
    check('DB javascript = texto do CRDT', jsPersisted?.content === 'JS-EDIT-B', jsPersisted ? `len=${jsPersisted.content.length}` : 'sem linha')

    console.log(' Cenário 4 — troca de volta: conteúdo restaurado do history')
    await fetch(`${API}/session-content/${sessionId}/challenges/1/change-language`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ contentType: ct, language: 'python' }),
    })
    await sleep(500)
    const pyBack = await row(sessionId, 1, ct, 'python')
    check('python restaurado do history', pyBack?.content === 'PY-CONTENT-ORIGINAL', pyBack ? `len=${pyBack.content.length}` : 'sem linha')

    B.ws.close()
  } finally {
    await pool.query(`DELETE FROM session_challenge_content_history WHERE session_id=$1`, [sessionId])
    await pool.query(`DELETE FROM session_challenge_content WHERE session_id=$1`, [sessionId])
    await pool.query(`DELETE FROM sessions WHERE id=$1`, [sessionId])
    await pool.end()
  }

  console.log(`\n Resultado: ${pass} passaram, ${fail} falharam`)
  process.exit(fail > 0 ? 1 : 0)
}
main().catch((e) => { console.error('ERRO FATAL:', e.message); process.exit(1) })