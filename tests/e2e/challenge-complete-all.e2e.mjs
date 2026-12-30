/**
 * E2E REGRESSIVO — Desafio completo em TODOS os 10 challenges (python).
 *
 * Para cada challenge:
 *  1. Seed da solução validada no CRDT → cliente converge.
 *  2. Execução ao vivo com o input do 1º caso de teste → output esperado.
 *  3. GET /challenges/:id/evaluate?sessionId= → TODOS os casos passam.
 *
 * Soluções validadas localmente contra a massa challenge_test_cases (oracle).
 * Nota: challenge 6 (Binary Search) — input no formato [nums..., target];
 * semântica correta do oracle (lo<=hi, índice ou -1).
 *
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
async function waitFor(pred, timeout = 20000, step = 200) {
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

const SOLUTIONS = {
  1: `import sys
n = int(sys.stdin.read().strip())
for i in range(1, n + 1):
    print('FizzBuzz' if i % 15 == 0 else 'Fizz' if i % 3 == 0 else 'Buzz' if i % 5 == 0 else i)`,
  2: `import json
import sys
args = json.loads(sys.stdin.read())
target, nums = args[-1], args[:-1]
seen = {}
for j, n in enumerate(nums):
    if target - n in seen:
        print(json.dumps([seen[target - n], j], separators=(',', ':')))
        break
    seen[n] = j
else:
    print(json.dumps([], separators=(',', ':')))`,
  3: `import json
import sys
args = json.loads(sys.stdin.read())
print(json.dumps(list(reversed(args)), separators=(',', ':')))`,
  4: `import sys
s = sys.stdin.read().strip()
print(s == s[::-1])`,
  5: `import sys
s = sys.stdin.read().strip()
stack = []
pairs = {')': '(', ']': '[', '}': '{'}
for c in s:
    if c in pairs:
        if not stack or stack[-1] != pairs[c]:
            print(False)
            sys.exit()
        stack.pop()
    else:
        stack.append(c)
print(not stack)`,
  6: `import json
import sys
args = json.loads(sys.stdin.read())
target = args[-1]
nums = args[:-1]
lo, hi = 0, len(nums) - 1
while lo <= hi:
    m = (lo + hi) // 2
    if nums[m] == target:
        print(m)
        sys.exit()
    elif nums[m] < target:
        lo = m + 1
    else:
        hi = m - 1
print(-1)`,
  7: `import sys
s = sys.stdin.read().strip()
seen = {}
start = 0
best = 0
for i, c in enumerate(s):
    if c in seen and seen[c] >= start:
        start = seen[c] + 1
    seen[c] = i
    best = max(best, i - start + 1)
print(best)`,
  8: `import json
import sys
import heapq
lists = json.loads(sys.stdin.read())
print(json.dumps(list(heapq.merge(*lists)), separators=(',', ':')))`,
  9: `import json
import sys
pair = json.loads(sys.stdin.read())
nums = sorted(pair[0] + pair[1])
n = len(nums)
print(float(nums[n // 2]) if n % 2 else (nums[n // 2 - 1] + nums[n // 2]) / 2)`,
  10: `import json
import sys
import re
pair = json.loads(sys.stdin.read())
print(json.dumps(bool(re.fullmatch(pair[1], pair[0]))))`,
}

async function connectWs(token, sessionId, challengeId, contentType, language) {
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
  const token = await login('candidate@test.com', 'password123')
  const { rows: u } = await pool.query(`SELECT id FROM users WHERE email='candidate@test.com'`)
  const sessionId = crypto.randomUUID()
  await pool.query(
    `INSERT INTO sessions (id, interviewer_id, status) VALUES ($1,$2,'active')`,
    [sessionId, u[0].id])

  // Massa challenge_test_cases (input do 1º caso para a execução ao vivo)
  const { rows: evalRows } = await pool.query(
    `SELECT challenge_id, input AS input_example, expected_output FROM challenge_test_cases ORDER BY challenge_id, id`)
  const firstCase = {}
  for (const r of evalRows) if (!firstCase[r.challenge_id]) firstCase[r.challenge_id] = r

  try {
    for (let cid = 1; cid <= 10; cid++) {
      const title = (await pool.query(`SELECT title FROM challenges WHERE id=$1`, [cid])).rows[0]?.title
      console.log(` Challenge ${cid} — ${title}`)
      const solution = SOLUTIONS[cid]

      const seedRes = await fetch(`${API}/crdt/seed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId, challengeId: cid, contentType: 'code', language: 'python', content: solution }),
      })
      check(`ch${cid}: seed aceito`, seedRes.ok && (await seedRes.json()).seeded === true, `status=${seedRes.status}`)

      const C = await connectWs(token, sessionId, cid, 'code', 'python')
      check(`ch${cid}: cliente converge com a solução`, await waitFor(() => C.text() === solution, 6000))

      const fc = firstCase[cid]
      const subRes = await fetch(`${API}/executions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId, challengeId: cid, language: 'python', code: solution, input: fc.input_example }),
      })
      check(`ch${cid}: submissão 202`, subRes.status === 202, `status=${subRes.status}`)
      const execution = (await subRes.json()).execution

      const sock = io(API, { transports: ['websocket'] })
      await new Promise((res) => sock.on('connect', res))
      const logs = []
      let completed = null
      sock.on(`execution-log-${execution.id}`, (l) => logs.push(l))
      sock.on(`execution-completed-${execution.id}`, (e) => { completed = e })
      sock.emit('join-execution', execution.id)

      const done = await waitFor(() => completed && completed.status === 'completed', 20000)
      check(`ch${cid}: execução completed`, done, `status=${completed?.status}`)
      const out = logs.map((l) => l.message ?? l).join('\n')
      check(`ch${cid}: output contém esperado`, out.includes(fc.expected_output.trim()),
        `esperado="${fc.expected_output.trim().slice(0, 30)}" obtido="${out.trim().slice(0, 50)}"`)
      sock.disconnect()
      C.ws.close()

      const evalRes = await fetch(`${API}/challenges/${cid}/evaluate?sessionId=${sessionId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      check(`ch${cid}: evaluate 200`, evalRes.ok, `status=${evalRes.status}`)
      const evalBody = await evalRes.json()
      const cases = Array.isArray(evalBody.evaluation) ? evalBody.evaluation : []
      const failed = cases.filter((c) => !c.passed)
      check(`ch${cid}: todos os casos passam`, cases.length > 0 && cases.every((c) => c.passed),
        failed.map((c) => `input="${c.input}" esperado="${c.expected}" obtido="${c.actual}"`).join(' | '))
    }
  } finally {
    await pool.query(`DELETE FROM logs WHERE execution_id IN (SELECT id FROM executions WHERE session_id=$1)`, [sessionId])
    await pool.query(`DELETE FROM executions WHERE session_id=$1`, [sessionId])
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