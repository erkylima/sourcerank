/**
 * E2E REGRESSIVO — Mudança de linguagem em TODAS as linguagens do runner.
 *
 * Ciclo: python → javascript → typescript → java → go → csharp → python.
 * Em cada passo:
 *  - change-language → 200;
 *  - conteúdo da linguagem anterior vai para history;
 *  - row atual passa à nova linguagem;
 *  - sync bidirecional (A→B e B→A) na chave CRDT da nova linguagem.
 * Ao final: python restaurado do history.
 *
 * Verificação exclusivamente via DB + eventos CRDT (sem screenshots/base64).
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
      ws,
      text: () => doc.getText('content').toString(),
      edit: (s) => doc.transact(() => {
        const t = doc.getText('content')
        t.delete(0, t.length)
        t.insert(0, s)
      }),
    }), 350))
    ws.on('error', () => resolve({ ws, text: () => '', edit: () => {} }))
  })
}

async function row(sessionId, challengeId, contentType) {
  const { rows } = await pool.query(
    `SELECT content, language FROM session_challenge_content WHERE session_id=$1 AND challenge_id=$2 AND content_type=$3`,
    [sessionId, challengeId, contentType])
  return rows[0] || null
}

async function historyRows(sessionId, challengeId, contentType) {
  const { rows } = await pool.query(
    `SELECT language, content FROM session_challenge_content_history WHERE session_id=$1 AND challenge_id=$2 AND content_type=$3`,
    [sessionId, challengeId, contentType])
  return rows
}

async function main() {
  const token = await login('candidate@test.com', 'password123')
  const { rows: u } = await pool.query(`SELECT id FROM users WHERE email='candidate@test.com'`)
  const sessionId = crypto.randomUUID()
  await pool.query(`INSERT INTO sessions (id, interviewer_id, status) VALUES ($1,$2,'active')`, [sessionId, u[0].id])
  const runId = crypto.randomUUID().slice(0, 6)
  const ct = `lc-all-${runId}`
  const CYCLE = ['javascript', 'typescript', 'java', 'go', 'csharp', 'python']

  try {
    // Estado inicial: python semeado e editado
    const seedRes = await fetch(`${API}/crdt/seed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ sessionId, challengeId: 1, contentType: ct, language: 'python', content: `PY-ORIG-${runId}` }),
    })
    check('seed python aceito', seedRes.ok && (await seedRes.json()).seeded === true)
    await sleep(1000)
    let A = await connect(token, sessionId, 1, ct, 'python')
    check('cliente python converge com o seed', await waitFor(() => A.text() === `PY-ORIG-${runId}`, 5000))
    A.edit(`PY-E1-${runId}`)
    check('edição python propagada', await waitFor(() => A.text() === `PY-E1-${runId}`, 3000))
    await sleep(1500)
    check('DB python persistiu', (await row(sessionId, 1, ct))?.content === `PY-E1-${runId}`)

    let prevLang = 'python'
    let prevContent = `PY-E1-${runId}`

    for (const lang of CYCLE) {
      console.log(` Passo — ${prevLang} → ${lang}`)
      const chRes = await fetch(`${API}/session-content/${sessionId}/challenges/1/change-language`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ contentType: ct, language: lang }),
      })
      check(`${prevLang}→${lang}: change-language 200`, chRes.ok, `status=${chRes.status}`)
      await sleep(500)

      const hist = await historyRows(sessionId, 1, ct)
      check(`${lang}: history contém ${prevLang}="${prevContent.slice(0, 20)}"`,
        hist.some((h) => h.language === prevLang && h.content === prevContent),
        `history=${JSON.stringify(hist.map((h) => [h.language, h.content.slice(0, 15)]))}`)

      const cur = await row(sessionId, 1, ct)
      check(`${lang}: row atual é ${lang}`, cur !== null && cur.language === lang, `lang=${cur?.language}`)

      // Sync bidirecional na chave da nova linguagem (exceto o passo final,
      // que valida a restauração do history sem sobrescrever a row)
      if (lang === CYCLE[CYCLE.length - 1]) {
        await sleep(1000)
        const pyBack = await row(sessionId, 1, ct)
        check('passo final: python restaurado do history',
          pyBack?.language === 'python' && pyBack?.content === `PY-E1-${runId}`,
          pyBack ? `lang=${pyBack.language} content="${pyBack.content.slice(0, 20)}"` : 'sem linha')
        continue
      }
      A.ws.close()
      const A2 = await connect(token, sessionId, 1, ct, lang)
      const B = await connect(token, sessionId, 1, ct, lang)
      const m1 = `EDIT-A-${lang}-${runId}`
      const m2 = `EDIT-B-${lang}-${runId}`
      A2.edit(m1)
      check(`${lang}: A→B`, await waitFor(() => B.text() === m1, 5000))
      B.edit(m2)
      check(`${lang}: B→A`, await waitFor(() => A2.text() === m2, 5000))

      prevLang = lang
      prevContent = m2
      A2.ws.close()
      B.ws.close()
    }
  } finally {
    await pool.query(`DELETE FROM session_challenge_content_history WHERE session_id=$1`, [sessionId])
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