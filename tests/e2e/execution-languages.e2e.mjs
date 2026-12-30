/**
 * E2E — Sincronia de execução em linguagens distintas.
 *
 * Para cada linguagem (python, javascript, typescript):
 *  - candidato submete código com marcador único;
 *  - entrevistador e candidato entram na sala da execução;
 *  - ambos recebem os MESMES logs e o MESMO resultado final;
 *  - DB registra a execução completed com output correto.
 *
 * Verificação exclusivamente via eventos socket + DB (sem screenshots/base64).
 */
import { io } from 'socket.io-client'
import pg from 'pg'
import crypto from 'node:crypto'

const API = process.env.API_URL || 'http://localhost:4000'
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL || 'postgresql://sourcerank:sourcerank_dev@localhost:5432/sourcerank',
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(pred, timeout = 30000, step = 200) {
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

const LANGUAGES = [
  { language: 'python', code: (m) => `print("${m}")` },
  { language: 'javascript', code: (m) => `console.log("${m}")` },
  { language: 'typescript', code: (m) => `console.log("${m}")` },
]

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
  const sessionId = crypto.randomUUID()
  await pool.query(
    `INSERT INTO sessions (id, interviewer_id, interviewee_id, status, interviewee_accepted, current_challenge_id, session_code)
     VALUES ($1, $2, $3, 'active', true, 1, $4)`,
    [sessionId, interviewerId, candidateId, sessionId.slice(0, 8).toUpperCase()]
  )

  const sockInterviewer = io(API, { transports: ['websocket'] })
  const sockCandidate = io(API, { transports: ['websocket'] })
  await Promise.all([
    new Promise((res) => sockInterviewer.on('connect', res)),
    new Promise((res) => sockCandidate.on('connect', res)),
  ])

  try {
    for (const { language, code } of LANGUAGES) {
      const marker = `EXEC-${language.toUpperCase()}-${runId}`
      console.log(` Cenário — execução ${language} (${marker})`)
      const subRes = await fetch(`${API}/executions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${candidateToken}` },
        body: JSON.stringify({ sessionId, challengeId: 1, language, code: code(marker) }),
      })
      if (subRes.status !== 202) throw new Error(`Submissão ${language} falhou: ${subRes.status}`)
      const execution = (await subRes.json()).execution

      const logsI = []
      const logsC = []
      let completedI = null
      let completedC = null
      sockInterviewer.on(`execution-log-${execution.id}`, (l) => logsI.push(l))
      sockCandidate.on(`execution-log-${execution.id}`, (l) => logsC.push(l))
      sockInterviewer.on(`execution-completed-${execution.id}`, (e) => { completedI = e })
      sockCandidate.on(`execution-completed-${execution.id}`, (e) => { completedC = e })

      sockInterviewer.emit('join-execution', execution.id)
      sockCandidate.emit('join-execution', execution.id)

      const done = await waitFor(() => completedI && completedC && completedI.status === 'completed', 30000)
      check(`${language}: ambos receberam execution-completed`, done, `I=${completedI?.status} C=${completedC?.status}`)

      const outI = logsI.map((l) => l.message ?? l).join('\n')
      const outC = logsC.map((l) => l.message ?? l).join('\n')
      check(`${language}: output do entrevistador contém o marcador`, outI.includes(marker), JSON.stringify(outI).slice(0, 80))
      check(`${language}: output do candidato contém o marcador`, outC.includes(marker), JSON.stringify(outC).slice(0, 80))
      check(`${language}: mesmo resultado para ambos`, outI === outC && outI !== '', `I="${outI.slice(0, 40)}" C="${outC.slice(0, 40)}"`)

      const { rows } = await pool.query(`SELECT output, status FROM executions WHERE id = $1`, [execution.id])
      check(`${language}: DB completed com output correto`,
        rows[0] && rows[0].status === 'completed' && rows[0].output?.includes(marker),
        rows[0] ? `status=${rows[0].status}` : 'sem linha')
    }
  } finally {
    sockInterviewer.disconnect()
    sockCandidate.disconnect()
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