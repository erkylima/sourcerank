/**
 * E2E determinístico do fluxo completo de entrevista (SourceRank).
 *
 * Cobre:
 *  1. Login entrevistador + criação de sessão (create-interview)
 *  2. Login candidato + request-access
 *  3. Entrevistador recebe 'candidate-access-request' via socket
 *  4. Aceite → status active, interviewee_accepted true
 *  5. Candidato polls GET /sessions/:id até aceito
 *  6. join-session via socket (ambos na sala)
 *  7. Execução de código (python) → status completed + output
 *  8. Logs em tempo real via socket (execution-log)
 *
 * Roda contra o stack docker-compose ativo. Saída: PASS/FAIL + exit code.
 */
import { io } from 'socket.io-client'
import pg from 'pg'
import crypto from 'node:crypto'

const API = process.env.API_URL || 'http://localhost:4000'
const DB = process.env.DATABASE_URL || 'postgresql://sourcerank:sourcerank_dev@localhost:5432/sourcerank'
const pool = new pg.Pool({ connectionString: DB })

let pass = 0
let fail = 0
const failures = []
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`) }
  else { fail++; failures.push(`${name}${detail ? ` — ${detail}` : ''}`); console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, timeoutMs = 8000, stepMs = 200) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) { if (pred()) return true; await sleep(stepMs) }
  return false
}

async function api(method, path, body, token) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  return { status: res.status, json }
}

async function login(email, password) {
  const { status, json } = await api('POST', '/auth/login', { email, password })
  if (status !== 200) throw new Error(`login ${email} falhou: ${status}`)
  return json.token
}

async function main() {
  const tokenInt = await login('interviewer@test.com', 'password123')
  const tokenCand = await login('candidate@test.com', 'password123')
  const { json: meInt } = await api('GET', '/auth/me', null, tokenInt)
  const interviewerId = meInt.user?.id

  // Sockets
  const intSocket = io(API, { transports: ['websocket'] })
  const candSocket = io(API, { transports: ['websocket'] })
  await Promise.all([
    waitFor(() => intSocket.connected),
    waitFor(() => candSocket.connected),
  ])

  // Entrevistador entra na sala própria para receber access-request
  intSocket.emit('join-room', `interviewer:${interviewerId}`)
  let accessRequest = null
  intSocket.on('candidate-access-request', (p) => { accessRequest = p })

  try {
    // ---------- 1. Criar sessão ----------
    const { status: s1, json: j1 } = await api('POST', '/sessions/create-interview', {}, tokenInt)
    check('1. create-interview → 201 + session', s1 === 201 && j1.session?.id, `status=${s1}`)
    const session = j1.session
    const sessionCode = session.session_code

    // ---------- 2. request-access ----------
    await sleep(300) // dá tempo do join-room processar
    const { status: s2, json: j2 } = await api('POST', '/sessions/request-access', { sessionCode }, tokenCand)
    check('2. request-access → 200 + session', s2 === 200 && j2.session?.id === session.id, `status=${s2}`)

    // ---------- 3. entrevistador recebe access-request ----------
    const gotReq = await waitFor(() => accessRequest !== null, 5000)
    check('3. socket: candidate-access-request recebido', gotReq, accessRequest ? JSON.stringify(accessRequest) : 'null')

    // ---------- 4. aceitar ----------
    const { status: s4, json: j4 } = await api('PATCH', `/sessions/${session.id}/accept`, {}, tokenInt)
    check('4. accept → session active + accepted', s4 === 200 && j4.session?.status === 'active' && j4.session?.interviewee_accepted === true,
      `status=${s4} session=${JSON.stringify(j4.session?.status)}/${j4.session?.interviewee_accepted}`)

    // ---------- 5. candidato poll até aceito ----------
    const { json: j5 } = await api('GET', `/sessions/${session.id}`, null, tokenCand)
    check('5. GET /sessions/:id reflete aceite', j5.session?.interviewee_accepted === true && j5.session?.status === 'active',
      `accepted=${j5.session?.interviewee_accepted} status=${j5.session?.status}`)

    // ---------- 6. join-session (sala) + broadcast de navegação ----------
    intSocket.emit('join-session', session.id)
    candSocket.emit('join-session', session.id)
    await sleep(500)
    // O broadcast de challenge-changed vem do socket do entrevistador (como no
    // frontend), não do HTTP PATCH. Entrevistador emite; candidato recebe.
    let challengeChanged = null
    candSocket.on(`session-challenge-changed-${session.id}`, (p) => { challengeChanged = p })
    intSocket.emit(`session-challenge-changed-${session.id}`, { challengeId: 10, index: 0 })
    const gotCh = await waitFor(() => challengeChanged !== null, 5000)
    check('6a. socket: challenge-changed broadcastado à sala', gotCh, challengeChanged ? JSON.stringify(challengeChanged) : 'null')

    // HTTP PATCH atualiza o current_challenge_id no banco
    const { json: j6 } = await api('PATCH', `/sessions/${session.id}/challenge`, { challengeId: 10 }, tokenInt)
    check('6b. PATCH /challenge atualiza current_challenge_id', j6.session?.current_challenge_id == 10,
      `current_challenge_id=${j6.session?.current_challenge_id}`)

    // ---------- 7. execução de código ----------
    const code = 'print("E2E-OK")\n'
    const { status: s7, json: j7 } = await api('POST', '/executions', { sessionId: session.id, challengeId: 10, language: 'python', code }, tokenCand)
    check('7. submit execution → 202 + execution', s7 === 202 && j7.execution?.id, `status=${s7}`)
    const executionId = j7.execution?.id

    // Candidato entra na sala da execução para receber logs
    candSocket.emit('join-execution', executionId)
    let gotLog = false
    candSocket.on(`execution-log-${executionId}`, () => { gotLog = true })
    await sleep(400)

    // poll status até terminais
    let exec = null
    let finished = false
    const start = Date.now()
    while (Date.now() - start < 20000) {
      const { json } = await api('GET', `/executions/${executionId}`, null, tokenCand)
      exec = json.execution
      if (exec && ['completed', 'failed', 'error'].includes(exec.status)) { finished = true; break }
      await sleep(500)
    }
    check('7b. execution completada', finished && exec?.status === 'completed', `status=${exec?.status}`)
    check('7c. output contém E2E-OK', exec?.output?.includes('E2E-OK'), `output=${JSON.stringify(exec?.output)}`)

    // ---------- 8. logs em tempo real ----------
    await sleep(500)
    check('8. socket: execution-log recebido', gotLog, gotLog ? 'sim' : 'não')

    // Cleanup
    await pool.query(`DELETE FROM logs WHERE execution_id = $1`, [executionId])
    await pool.query(`DELETE FROM executions WHERE id = $1`, [executionId])
    await pool.query(`DELETE FROM session_challenge_content WHERE session_id = $1`, [session.id])
    await pool.query(`DELETE FROM sessions WHERE id = $1`, [session.id])
  } finally {
    intSocket.close()
    candSocket.close()
    await pool.end()
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (failures.length) console.log('Falhas:\n- ' + failures.join('\n- '))
  process.exit(fail ? 1 : 0)
}

main().catch((err) => { console.error('ERRO FATAL:', err.message); process.exit(1) })