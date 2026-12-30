/**
 * E2E — Execução síncrona: ambos os usuários veem o MESMO resultado.
 *
 * Fluxo: candidato submete execução → runner executa → logs via API →
 * socket 'execution-log-{id}' e 'execution-completed-{id}' para a sala
 * 'execution:{id}'. Entrevistador e candidato entram na sala e devem
 * receber os mesmos logs e o mesmo resultado final.
 *
 * Verificação: eventos recebidos por DOIS sockets + output no DB.
 */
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
  await pool.query(
    `INSERT INTO sessions (id, interviewer_id, interviewee_id, status, interviewee_accepted, current_challenge_id, session_code)
     VALUES ($1, $2, $3, 'active', true, 1, $4)`,
    [sessionId, interviewerId, candidateId, sessionId.slice(0, 8).toUpperCase()]
  )

  // Dois sockets: entrevistador e candidato
  const sockInterviewer = io(API, { transports: ['websocket'] })
  const sockCandidate = io(API, { transports: ['websocket'] })
  await Promise.all([
    new Promise((res) => sockInterviewer.on('connect', res)),
    new Promise((res) => sockCandidate.on('connect', res)),
  ])

  // Submissão da execução (candidato) com marcador único
  const code = 'print("SYNC-EXEC-99")'
  const subRes = await fetch(`${API}/executions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${candidateToken}` },
    body: JSON.stringify({ sessionId, challengeId: 1, language: 'python', code }),
  })
  if (subRes.status !== 202) throw new Error(`Submissão falhou: ${subRes.status}`)
  const execution = (await subRes.json()).execution

  // Listeners registrados ANTES de qualquer espera (o runner conclui em ~15ms).
  const logsI = []
  const logsC = []
  let completedI = null
  let completedC = null
  sockInterviewer.on(`execution-log-${execution.id}`, (l) => logsI.push(l))
  sockCandidate.on(`execution-log-${execution.id}`, (l) => logsC.push(l))
  sockInterviewer.on(`execution-completed-${execution.id}`, (e) => { completedI = e })
  sockCandidate.on(`execution-completed-${execution.id}`, (e) => { completedC = e })

  // Ambos entram na sala da execução (join-execution recebe o id como string).
  sockInterviewer.emit('join-execution', execution.id)
  sockCandidate.emit('join-execution', execution.id)

  const done = await waitFor(() => completedI && completedC && completedI.status === 'completed', 20000)
  check('ambos receberam execution-completed', done, `I=${completedI?.status} C=${completedC?.status}`)

  check('entrevistador recebeu logs', logsI.length > 0, `n=${logsI.length}`)
  check('candidato recebeu logs', logsC.length > 0, `n=${logsC.length}`)

  const msgsI = logsI.map((l) => l.message ?? l).join('\n')
  const msgsC = logsC.map((l) => l.message ?? l).join('\n')
  const outI = msgsI
  const outC = msgsC
  check('output do entrevistador contém o marcador', outI.includes('SYNC-EXEC-99'), JSON.stringify(outI).slice(0, 80))
  check('output do candidato contém o marcador', outC.includes('SYNC-EXEC-99'), JSON.stringify(outC).slice(0, 80))
  check('mesmo resultado para ambos', outI === outC && outI !== '', `I=${JSON.stringify(outI).slice(0, 60)} C=${JSON.stringify(outC).slice(0, 60)}`)

  // Output persistido no DB (fonte da verdade)
  const { rows } = await pool.query(`SELECT output, status FROM executions WHERE id = $1`, [execution.id])
  check('DB: execução completed com output correto',
    rows[0] && rows[0].status === 'completed' && rows[0].output?.includes('SYNC-EXEC-99'),
    rows[0] ? `status=${rows[0].status}` : 'sem linha')

  sockInterviewer.disconnect()
  sockCandidate.disconnect()
  await pool.query(`DELETE FROM logs WHERE execution_id = $1`, [execution.id])
  await pool.query(`DELETE FROM executions WHERE id = $1`, [execution.id])
  await pool.query(`DELETE FROM session_challenge_content WHERE session_id = $1`, [sessionId])
  await pool.query(`DELETE FROM sessions WHERE id = $1`, [sessionId])
  await pool.end()

  console.log(`\n Resultado: ${pass} passaram, ${fail} falharam`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('ERRO FATAL:', e.message)
  process.exit(1)
})