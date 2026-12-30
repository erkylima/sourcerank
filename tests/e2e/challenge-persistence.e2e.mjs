/**
 * E2E — Persistência do valor do desafio a partir da fonte da verdade.
 *
 * Garante, de forma determinística:
 *  1. Race de seed: dois clientes pedem seed simultâneo para o mesmo challenge
 *     novo → o relay (fonte da verdade) insere UMA vez; DB sem duplicação.
 *  2. Troca de challenge: conteúdo do challenge antigo permanece intacto; o
 *     novo challenge é semeado uma única vez (sem duplicação).
 *  3. Persistência da fonte da verdade: edição no CRDT → worker persiste no
 *     DB exatamente o texto do relay (sem duplicação).
 *
 * Mimica o fluxo pós-fix do frontend: seed atômico via POST /crdt/seed.
 * Verificação exclusivamente via DB/logs (sem screenshots/base64).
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
async function waitFor(pred, timeout = 6000, step = 150) {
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

async function seed(token, sessionId, challengeId, contentType, language, content) {
  const r = await fetch(`${API}/crdt/seed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ sessionId, challengeId, contentType, language, content }),
  })
  if (!r.ok) throw new Error(`Seed falhou: ${r.status} ${await r.text()}`)
  return r.json()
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
  const client = {
    doc,
    ws,
    text: () => doc.getText('content').toString(),
    edit: (s) => doc.transact(() => {
      const t = doc.getText('content')
      t.delete(0, t.length)
      t.insert(0, s)
    }),
  }
  return new Promise((resolve) => {
    ws.on('open', () => setTimeout(() => resolve(client), 350))
    ws.on('error', () => resolve(client))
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
  const token = await login('candidate@test.com', 'password123')
  const { rows: u } = await pool.query(`SELECT id FROM users WHERE email = 'candidate@test.com'`)
  const starter = (await pool.query(`SELECT content FROM starter_codes WHERE language = 'python'`)).rows[0].content

  const sessionId = crypto.randomUUID()
  await pool.query(
    `INSERT INTO sessions (id, interviewer_id, status) VALUES ($1, $2, 'active')`,
    [sessionId, u[0].id]
  )
  const runId = crypto.randomUUID().slice(0, 6)

  try {
    console.log(' Cenário 1 — race de seed simultâneo (2 clientes, mesmo challenge novo)')
    {
      const ct = `race-${runId}`
      const [r1, r2] = await Promise.all([
        seed(token, sessionId, 1, ct, 'python', starter),
        seed(token, sessionId, 1, ct, 'python', starter),
      ])
      check('um seed aceito e um recusado', (r1.seeded && !r2.seeded) || (r2.seeded && !r1.seeded), JSON.stringify({ r1, r2 }))

      await sleep(2000) // worker event-driven
      const row = await dbContent(sessionId, 1, ct)
      check('DB persistiu o seed exatamente uma vez', row && row.content === starter,
        row ? `len=${row.content.length} esperado=${starter.length}` : 'sem linha')
      check('sem duplicação', row && row.content.length === starter.length,
        row ? `len=${row.content.length}` : 'sem linha')
    }

    console.log(' Cenário 2 — troca de challenge: antigo intacto, novo semeado uma vez')
    {
      const ct = `switch-${runId}`
      // Challenge antigo (1) com conteúdo próprio
      const A = await connect(token, sessionId, 1, ct, 'python')
      A.edit('OLD-CODE-CHALLENGE-1')
      check('cliente antigo edita', await waitFor(() => A.text() === 'OLD-CODE-CHALLENGE-1', 3000))
      await sleep(2000)
      const oldRow = await dbContent(sessionId, 1, ct)
      check('DB do challenge antigo persistiu a edição', oldRow && oldRow.content === 'OLD-CODE-CHALLENGE-1')

      // Troca para challenge novo (2): seed via API (fonte da verdade)
      const seedRes = await seed(token, sessionId, 2, ct, 'python', starter)
      check('seed do novo challenge aceito', seedRes.seeded === true, JSON.stringify(seedRes))
      await sleep(2000)
      const newRow = await dbContent(sessionId, 2, ct)
      check('DB do novo challenge = seed (sem duplicação)',
        newRow && newRow.content === starter,
        newRow ? `len=${newRow.content.length} esperado=${starter.length}` : 'sem linha')

      // Challenge antigo permanece intacto (fonte da verdade por chave)
      const oldRowAfter = await dbContent(sessionId, 1, ct)
      check('challenge antigo não foi alterado pela troca',
        oldRowAfter && oldRowAfter.content === 'OLD-CODE-CHALLENGE-1')

      // Edição no novo challenge → persistência da fonte da verdade
      const B = await connect(token, sessionId, 2, ct, 'python')
      check('cliente novo converge com o seed', await waitFor(() => B.text() === starter, 5000))
      B.edit('NEW-EDIT-CHALLENGE-2')
      check('edição propagada no CRDT', await waitFor(() => B.text() === 'NEW-EDIT-CHALLENGE-2', 3000))
      await sleep(2000)
      const editedRow = await dbContent(sessionId, 2, ct)
      check('DB = texto do relay (fonte da verdade), sem duplicação',
        editedRow && editedRow.content === 'NEW-EDIT-CHALLENGE-2',
        editedRow ? `len=${editedRow.content.length}` : 'sem linha')

      A.ws.close()
      B.ws.close()
    }

    console.log(' Cenário 3 — re-seed idempotente (não duplica conteúdo já existente)')
    {
      const ct = `reseed-${runId}`
      await seed(token, sessionId, 3, ct, 'python', starter)
      await sleep(1500)
      const again = await seed(token, sessionId, 3, ct, 'python', 'OUTRO-CONTEUDO')
      check('re-seed recusado (doc tem conteúdo)', again.seeded === false, JSON.stringify(again))
      await sleep(1500)
      const row = await dbContent(sessionId, 3, ct)
      check('DB mantém o conteúdo original (sem sobrescrever/duplicar)',
        row && row.content === starter,
        row ? `len=${row.content.length}` : 'sem linha')
    }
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