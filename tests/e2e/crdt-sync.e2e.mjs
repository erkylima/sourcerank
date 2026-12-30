/**
 * E2E determinístico do sync CRDT (SourceRank).
 *
 * Cobre os cenários:
 *  1. Convergência básica (2 clientes, A edita → B recebe exato)
 *  2. Broadcast multi-cliente (3 clientes)
 *  3. Join tardio (C recebe estado existente)
 *  4. Seed com relay vazio + sem duplicação quando relay já tem conteúdo
 *  5. Persistência event-driven do worker (DB com conteúdo completo, não 0 chars)
 *  6. Reconexão (desconecta, edita local, reconecta → converge)
 *  7. Restart do relay (estado restaurado via seed; worker persiste completo)
 *
 * Roda contra o stack docker-compose ativo. Saída: linhas PASS/FAIL + exit code.
 */
import * as Y from 'yjs'
import WebSocket from 'ws'
import pg from 'pg'
import { execSync } from 'node:child_process'
import crypto from 'node:crypto'

const API = process.env.API_URL || 'http://localhost:4000'
const DB = process.env.DATABASE_URL || 'postgresql://sourcerank:sourcerank_dev@localhost:5432/sourcerank'

const pool = new pg.Pool({ connectionString: DB })

let pass = 0
let fail = 0
const failures = []

function check(name, cond, detail = '') {
  if (cond) {
    pass++
    console.log(`PASS  ${name}`)
  } else {
    fail++
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(pred, timeoutMs = 5000, stepMs = 100) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true
    await sleep(stepMs)
  }
  return false
}

async function login(email, password) {
  const res = await fetch(`${API}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  if (!res.ok) throw new Error(`login falhou: ${res.status}`)
  return (await res.json()).token
}

function connect(token, params) {
  const doc = new Y.Doc()
  const url = new URL(`${API.replace(/^http/, 'ws')}/yjs`)
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  url.searchParams.set('token', token)

  const ws = new WebSocket(url.toString())
  ws.binaryType = 'arraybuffer'
  ws.onmessage = (ev) => {
    try {
      Y.applyUpdate(doc, new Uint8Array(ev.data), 'relay')
    } catch (e) {
      console.error('apply error:', e.message)
    }
  }
  // Envia edições locais ao relay (igual ao crdt-sync.service.ts do frontend)
  doc.on('update', (update, origin) => {
    if (origin === 'relay') return
    if (ws.readyState === WebSocket.OPEN) ws.send(update)
  })

  const client = { doc, ws, text: () => doc.getText('content').toString() }
  return new Promise((resolve) => {
    // Dá tempo ao relay registrar o cliente na sessão (getSessionWithSnapshot é
    // async); sem isso, broadcasts podem chegar antes do cliente estar na sala.
    ws.on('open', () => setTimeout(() => resolve(client), 350))
    ws.on('error', (e) => {
      console.error('[e2e] ws error:', e.message)
      resolve(client)
    })
  })
}

// Simula o seed do frontend: só publica se o doc local estiver vazio após
// receber o estado do relay (idêntico à lógica de crdt-sync.service.ts).
async function seedIfEmpty(client, seedContent) {
  await waitFor(() => client.text() !== '' || client.ws.readyState === WebSocket.OPEN, 3000)
  await sleep(300) // dá tempo ao relay enviar estado inicial
  if (client.text() === '' && seedContent) {
    client.doc.transact(() => client.doc.getText('content').insert(0, seedContent))
  }
}

async function edit(client, content) {
  client.doc.transact(() => {
    const t = client.doc.getText('content')
    t.delete(0, t.length)
    t.insert(0, content)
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

  // Sessão de teste dedicada (não colide com sessões reais)
  const sessionId = crypto.randomUUID()
  const { rows: u } = await pool.query(`SELECT id FROM users WHERE email = 'candidate@test.com'`)
  const interviewerId = u[0].id
  await pool.query(
    `INSERT INTO sessions (id, interviewer_id, status, session_code) VALUES ($1, $2, 'active', $3)`,
    [sessionId, interviewerId, sessionId.slice(0, 8).toUpperCase()]
  )

  const CHALLENGE = 10
  const base = { sessionId, challengeId: String(CHALLENGE) }
  // Isola cada execução: contentType único por run evita estado obsoleto do
  // relay (sessões em memória persistem entre execuções) e colisão de linhas DB.
  const runId = crypto.randomUUID().slice(0, 8)
  const ct = (n) => `${n}-${runId}`

  try {
    // ---------- Cenário 1: convergência básica ----------
    {
      const A = await connect(token, { ...base, contentType: ct('s1'), language: 'python' })
      const B = await connect(token, { ...base, contentType: ct('s1'), language: 'python' })
      await waitFor(() => A.text() !== undefined, 2000)
      await edit(A, 'HELLO')
      const ok = await waitFor(() => B.text() === 'HELLO', 5000)
      check('1. convergência básica A→B', ok, `B.text=${JSON.stringify(B.text())}`)
      A.ws.close(); B.ws.close()
    }

    // ---------- Cenário 2: broadcast 3 clientes ----------
    {
      const key = { ...base, contentType: ct('s2'), language: 'go' }
      const A = await connect(token, key)
      const B = await connect(token, key)
      const C = await connect(token, key)
      await edit(A, 'MULTI')
      const okB = await waitFor(() => B.text() === 'MULTI', 5000)
      const okC = await waitFor(() => C.text() === 'MULTI', 5000)
      check('2. broadcast A→B e A→C', okB && okC, `B=${JSON.stringify(B.text())} C=${JSON.stringify(C.text())}`)
      A.ws.close(); B.ws.close(); C.ws.close()
    }

    // ---------- Cenário 3: join tardio ----------
    {
      const key = { ...base, contentType: ct('s3'), language: 'java' }
      const A = await connect(token, key)
      await edit(A, 'EARLY')
      await waitFor(() => A.text() === 'EARLY', 3000)
      await sleep(800) // deixa o update propagar ao relay antes do join tardio
      const C = await connect(token, key)
      const ok = await waitFor(() => C.text() === 'EARLY', 5000)
      check('3. join tardio recebe estado existente', ok, `C.text=${JSON.stringify(C.text())}`)
      A.ws.close(); C.ws.close()
    }

    // ---------- Cenário 4: seed com relay vazio + sem duplicação ----------
    {
      const key = { ...base, contentType: ct('s4'), language: 'python' }
      const A = await connect(token, key)
      await seedIfEmpty(A, 'BASE-CONTENT')
      await waitFor(() => A.text() === 'BASE-CONTENT', 5000)
      // Worker deve persistir o seed (conteúdo completo, não 0 chars)
      await sleep(1500)
      const row = await dbContent(sessionId, CHALLENGE, ct('s4'))
      check('4a. seed persistido pelo worker (não 0 chars)', row && row.content === 'BASE-CONTENT',
        row ? `content=${JSON.stringify(row.content)}` : 'sem linha')

      // Segundo cliente: relay já tem conteúdo → não duplica
      const B = await connect(token, key)
      await seedIfEmpty(B, 'BASE-CONTENT')
      await sleep(1000)
      const okNoDup = await waitFor(() => B.text() === 'BASE-CONTENT', 5000)
      check('4b. seed sem duplicação (2º cliente)', okNoDup && B.text() === 'BASE-CONTENT',
        `B.text=${JSON.stringify(B.text())}`)
      A.ws.close(); B.ws.close()
    }

    // ---------- Cenário 5: persistência event-driven (worker) ----------
    {
      const key = { ...base, contentType: ct('s5'), language: 'python' }
      const A = await connect(token, key)
      await edit(A, 'PERSIST-ME')
      await waitFor(() => A.text() === 'PERSIST-ME', 3000)
      await sleep(1500) // worker consome evento Redis
      const row = await dbContent(sessionId, CHALLENGE, ct('s5'))
      check('5. worker persiste conteúdo completo no DB', row && row.content === 'PERSIST-ME',
        row ? `content=${JSON.stringify(row.content)}` : 'sem linha')
      A.ws.close()
    }

    // ---------- Cenário 6: reconexão ----------
    {
      const key = { ...base, contentType: ct('s6'), language: 'csharp' }
      const A = await connect(token, key)
      const B = await connect(token, key)
      await edit(A, 'FIRST')
      await waitFor(() => B.text() === 'FIRST', 5000)
      B.ws.close()
      await sleep(300)
      // B reconecta, recebe o estado existente e então edita
      const B2 = await connect(token, key)
      await waitFor(() => B2.text() === 'FIRST', 5000)
      await edit(B2, 'SECOND')
      const okA = await waitFor(() => A.text() === 'SECOND', 5000)
      check('6. reconexão convergiu (B edita após reconectar)', okA, `A.text=${JSON.stringify(A.text())}`)
      A.ws.close(); B2.ws.close()
    }

    // ---------- Cenário 7: restart do relay ----------
    {
      const key = { ...base, contentType: ct('s7'), language: 'go' }
      const A = await connect(token, key)
      await seedIfEmpty(A, 'AFTER-RESTART')
      await waitFor(() => A.text() === 'AFTER-RESTART', 5000)
      await sleep(1500)

      execSync('docker compose restart yjs-relay', { stdio: 'ignore' })
      await sleep(2000)

      const A2 = await connect(token, key)
      await seedIfEmpty(A2, 'AFTER-RESTART')
      const ok = await waitFor(() => A2.text() === 'AFTER-RESTART', 6000)
      check('7a. restart do relay: conteúdo restaurado via seed', ok, `A2.text=${JSON.stringify(A2.text())}`)

      await sleep(1500)
      const row = await dbContent(sessionId, CHALLENGE, ct('s7'))
      check('7b. restart do relay: worker persiste completo', row && row.content === 'AFTER-RESTART',
        row ? `content=${JSON.stringify(row.content)}` : 'sem linha')
      A.ws.close(); A2.ws.close()
    }
  } finally {
    // Cleanup
    await pool.query(`DELETE FROM session_challenge_content WHERE session_id = $1`, [sessionId])
    await pool.query(`DELETE FROM sessions WHERE id = $1`, [sessionId])
    await pool.end()
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (failures.length) console.log('Falhas:\n- ' + failures.join('\n- '))
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error('ERRO FATAL:', err.message)
  process.exit(1)
})