/**
 * Repro da troca de challenge: observa se o conteúdo duplica ao mudar de desafio.
 * Mimica o frontend (seed condicional) e inspeciona relay + DB.
 */
import * as Y from 'yjs'
import WebSocket from 'ws'
import pg from 'pg'
import crypto from 'node:crypto'

const API = 'http://localhost:4000'
const pool = new pg.Pool({ connectionString: 'postgresql://sourcerank:sourcerank_dev@localhost:5432/sourcerank' })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, t = 6000, s = 150) { const st = Date.now(); while (Date.now() - st < t) { if (pred()) return true; await sleep(s) } return false }

async function login(email, p) {
  const r = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: p }) })
  return (await r.json()).token
}

function connect(token, sessionId, challengeId, contentType, language, seedContent) {
  const doc = new Y.Doc()
  const url = new URL(`ws://localhost:4000/yjs`)
  url.searchParams.set('sessionId', sessionId)
  url.searchParams.set('challengeId', String(challengeId))
  url.searchParams.set('contentType', contentType)
  url.searchParams.set('language', language)
  url.searchParams.set('token', token)
  const ws = new WebSocket(url.toString())
  ws.binaryType = 'arraybuffer'
  let seeded = false
  ws.onmessage = (ev) => {
    Y.applyUpdate(doc, new Uint8Array(ev.data), 'relay')
    if (!seeded && seedContent && doc.getText('content').toString() === '') {
      seeded = true
      doc.transact(() => doc.getText('content').insert(0, seedContent))
      console.log(`[seed] challenge ${challengeId}: inserido seed (${seedContent.length} chars)`)
    }
  }
  doc.on('update', (u, o) => { if (o !== 'relay' && ws.readyState === WebSocket.OPEN) ws.send(u) })
  const client = { doc, ws, text: () => doc.getText('content').toString() }
  return new Promise((res) => { ws.on('open', () => setTimeout(() => res(client), 350)); ws.on('error', () => res(client)) })
}

async function dbContent(sessionId, challengeId, contentType) {
  const { rows } = await pool.query(`SELECT content, language FROM session_challenge_content WHERE session_id=$1 AND challenge_id=$2 AND content_type=$3`, [sessionId, challengeId, contentType])
  return rows[0] || null
}

async function main() {
  const token = await login('candidate@test.com', 'password123')
  const sessionId = crypto.randomUUID()
  const { rows: u } = await pool.query(`SELECT id FROM users WHERE email='candidate@test.com'`)
  await pool.query(`INSERT INTO sessions (id, interviewer_id, status) VALUES ($1,$2,'active')`, [sessionId, u[0].id])

  const runId = crypto.randomUUID().slice(0, 6)
  const ct = `rc-${runId}`

  // Challenge antigo (10): edita
  const A = await connect(token, sessionId, 10, ct, 'python', null)
  A.doc.transact(() => { const t = A.doc.getText('content'); t.delete(0, t.length); t.insert(0, 'OLD-CODE-10') })
  await waitFor(() => A.text() === 'OLD-CODE-10', 3000)
  await sleep(1500)
  console.log('DB challenge 10:', JSON.stringify((await dbContent(sessionId, 10, ct))?.content))

  // Troca para challenge novo (1): seed com conteúdo base do novo desafio
  // (o hook carregaria o starter do challenge 1 em python = 283 chars)
  const starter = (await pool.query(`SELECT content FROM starter_codes WHERE language='python'`)).rows[0].content
  const B = await connect(token, sessionId, 1, ct, 'python', starter)
  await waitFor(() => B.text() === starter, 5000)
  await sleep(1500)
  const row1 = await dbContent(sessionId, 1, ct)
  console.log('DB challenge 1:', row1 ? `len=${row1.content.length} dup=${row1.content === starter + starter}` : 'sem linha')
  console.log('B.text len:', B.text().length, 'dup:', B.text() === starter + starter)

  // Cleanup
  await pool.query(`DELETE FROM session_challenge_content WHERE session_id=$1`, [sessionId])
  await pool.query(`DELETE FROM sessions WHERE id=$1`, [sessionId])
  await pool.end()
  A.ws.close(); B.ws.close()
}
main().catch((e) => { console.error('ERRO:', e.message); process.exit(1) })