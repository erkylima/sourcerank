/**
 * Gerador determinístico de casos de teste (massa de dados) por challenge.
 *
 * Usa PRNG com seed fixa (mulberry32) + oracle (implementação de referência
 * óbvia/correta) para calcular o expected_output de cada caso — bordas +
 * aleatórios. Upsert pela UNIQUE (challenge_id, input) → seed idempotente
 * (re-rodar produz os mesmos casos).
 *
 * Rodar: docker exec sr_api npx ts-node src/scripts/generate-test-cases.ts
 */
import { Pool } from 'pg'
import config from '../config/env'

// PRNG determinístico
function mulberry32(a: number) {
  return function () {
    let t = (a += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
const rnd = mulberry32(0x5008)
function randInt(min: number, max: number): number {
  return min + Math.floor(rnd() * (max - min + 1))
}
function pick<T>(arr: T[]): T {
  return arr[Math.floor(rnd() * arr.length)]
}

interface TestCase {
  input: string
  expected: string
  kind: 'edge' | 'random'
}

// ---------- Oracles (implementações de referência) ----------

function oracleFizzBuzz(n: number): string {
  const out: string[] = []
  for (let i = 1; i <= n; i++) {
    out.push(i % 15 === 0 ? 'FizzBuzz' : i % 3 === 0 ? 'Fizz' : i % 5 === 0 ? 'Buzz' : String(i))
  }
  return out.join('\n')
}

function oracleTwoSum(nums: number[], target: number): [number, number] | null {
  for (let j = 0; j < nums.length; j++) {
    for (let i = 0; i < j; i++) {
      if (nums[i] + nums[j] === target) return [i, j]
    }
  }
  return null
}

function oracleReverse(args: string[]): string[] {
  return [...args].reverse()
}

function oraclePalindrome(s: string): boolean {
  return s === [...s].reverse().join('')
}

function oracleValidParentheses(s: string): boolean {
  const stack: string[] = []
  const pairs: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
  for (const c of s) {
    if (c in pairs) {
      if (stack.length === 0 || stack[stack.length - 1] !== pairs[c]) return false
      stack.pop()
    } else {
      stack.push(c)
    }
  }
  return stack.length === 0
}

function oracleBinarySearch(nums: number[], target: number): number {
  let lo = 0
  let hi = nums.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (nums[mid] === target) return mid
    if (nums[mid] < target) lo = mid + 1
    else hi = mid - 1
  }
  return -1
}

function oracleLongestSubstring(s: string): number {
  const seen = new Map<string, number>()
  let start = 0
  let best = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (seen.has(c) && seen.get(c)! >= start) start = seen.get(c)! + 1
    seen.set(c, i)
    best = Math.max(best, i - start + 1)
  }
  return best
}

function oracleMergeK(lists: number[][]): number[] {
  return lists.flat().sort((a, b) => a - b)
}

function oracleMedian(nums1: number[], nums2: number[]): number {
  const nums = [...nums1, ...nums2].sort((a, b) => a - b)
  const n = nums.length
  return n % 2 === 1 ? nums[(n - 1) >> 1] : (nums[n / 2 - 1] + nums[n / 2]) / 2
}

function oracleRegexMatch(s: string, p: string): boolean {
  return new RegExp(`^${p}$`).test(s)
}

/** Formata como Python: float inteiro → '5.0'; bool → 'True'/'False'; lista compacta sem espaços. */
function pyFloat(x: number): string {
  return Number.isInteger(x) ? `${x}.0` : String(x)
}
function pyBool(b: boolean): string {
  return b ? 'True' : 'False'
}
function jsonCompact(arr: string[]): string {
  return '[' + arr.map((s) => JSON.stringify(s)).join(',') + ']'
}

// ---------- Geradores por challenge ----------

function genFizzBuzz(): TestCase[] {
  const cases: TestCase[] = []
  for (const n of [1, 3, 5, 15, 30]) cases.push({ input: String(n), expected: oracleFizzBuzz(n), kind: 'edge' })
  for (let i = 0; i < 20; i++) {
    const n = randInt(1, 200)
    cases.push({ input: String(n), expected: oracleFizzBuzz(n), kind: 'random' })
  }
  return cases
}

function genTwoSum(): TestCase[] {
  const cases: TestCase[] = []
  // borda: array mínimo com par
  cases.push({ input: JSON.stringify([1, 2, 3]), expected: JSON.stringify(oracleTwoSum([1, 2], 3)!), kind: 'edge' })
  for (let i = 0; i < 24; i++) {
    const len = randInt(2, 7)
    // valores distintos (sem duplicados → par único, semântica determinística)
    const nums = new Set<number>()
    while (nums.size < len) nums.add(randInt(-20, 40))
    const arr = [...nums]
    const i = randInt(0, arr.length - 1)
    let j = randInt(0, arr.length - 1)
    while (j === i) j = randInt(0, arr.length - 1)
    const target = arr[i] + arr[j]
    const full = [...arr, target]
    const expected = oracleTwoSum(arr, target)
    cases.push({ input: JSON.stringify(full), expected: JSON.stringify(expected!), kind: 'random' })
  }
  return cases
}

function genReverse(): TestCase[] {
  const cases: TestCase[] = []
  cases.push({ input: JSON.stringify([]), expected: jsonCompact(oracleReverse([])), kind: 'edge' })
  cases.push({ input: JSON.stringify(['x']), expected: jsonCompact(oracleReverse(['x'])), kind: 'edge' })
  cases.push({ input: JSON.stringify(['h', 'e', 'l', 'l', 'o']), expected: jsonCompact(oracleReverse(['h', 'e', 'l', 'l', 'o'])), kind: 'edge' })
  for (let i = 0; i < 20; i++) {
    const len = randInt(1, 8)
    const arr: string[] = []
    for (let k = 0; k < len; k++) arr.push(String(randInt(0, 999)))
    cases.push({ input: JSON.stringify(arr), expected: jsonCompact(oracleReverse(arr)), kind: 'random' })
  }
  return cases
}

function genPalindrome(): TestCase[] {
  const cases: TestCase[] = []
  for (const s of ['1', '121', '123', '0', '1221']) cases.push({ input: s, expected: pyBool(oraclePalindrome(s)), kind: 'edge' })
  for (let i = 0; i < 20; i++) {
    const base = String(randInt(1, 99999))
    const s = rnd() < 0.5 ? base + [...base].reverse().join('') : base + String(randInt(0, 9))
    cases.push({ input: s, expected: pyBool(oraclePalindrome(s)), kind: 'random' })
  }
  return cases
}

function genParentheses(): TestCase[] {
  const cases: TestCase[] = []
  for (const s of ['', '()', '(]', '([)]', '((()', '[]', '{()}[]']) cases.push({ input: s, expected: pyBool(oracleValidParentheses(s)), kind: 'edge' })
  const alphabet = ['(', ')', '[', ']', '{', '}']
  for (let i = 0; i < 20; i++) {
    const len = randInt(2, 12)
    let s = ''
    for (let k = 0; k < len; k++) s += pick(alphabet)
    cases.push({ input: s, expected: pyBool(oracleValidParentheses(s)), kind: 'random' })
  }
  return cases
}

function genBinarySearch(): TestCase[] {
  const cases: TestCase[] = []
  // Input no formato legado: [nums..., target] (target = último elemento)
  for (const [nums, target] of [[[], 5], [[1], 1], [[1, 2, 3], 2], [[1, 2, 3], 9]] as [number[], number][]) {
    cases.push({ input: JSON.stringify([...nums, target]), expected: String(oracleBinarySearch(nums, target)), kind: 'edge' })
  }
  for (let i = 0; i < 24; i++) {
    const len = randInt(1, 10)
    const nums = new Set<number>()
    while (nums.size < len) nums.add(randInt(-50, 50))
    const arr = [...nums].sort((a, b) => a - b)
    const present = rnd() < 0.6
    const target = present ? pick(arr) : arr[arr.length - 1] + randInt(1, 20)
    cases.push({ input: JSON.stringify([...arr, target]), expected: String(oracleBinarySearch(arr, target)), kind: 'random' })
  }
  return cases
}

function genLongestSubstring(): TestCase[] {
  const cases: TestCase[] = []
  for (const s of ['a', 'aa', 'abcabcbb', 'bbbbb', 'pwwkew']) cases.push({ input: s, expected: String(oracleLongestSubstring(s)), kind: 'edge' })
  const alphabet = 'abcde'
  for (let i = 0; i < 20; i++) {
    const len = randInt(3, 15)
    let s = ''
    for (let k = 0; k < len; k++) s += alphabet[randInt(0, alphabet.length - 1)]
    cases.push({ input: s, expected: String(oracleLongestSubstring(s)), kind: 'random' })
  }
  return cases
}

function genMergeK(): TestCase[] {
  const cases: TestCase[] = []
  cases.push({ input: JSON.stringify([[], [1]]), expected: JSON.stringify(oracleMergeK([[], [1]])), kind: 'edge' })
  cases.push({ input: JSON.stringify([[1], [2]]), expected: JSON.stringify(oracleMergeK([[1], [2]])), kind: 'edge' })
  cases.push({ input: JSON.stringify([[1, 4, 5], [1, 3, 4], [2, 6]]), expected: JSON.stringify(oracleMergeK([[1, 4, 5], [1, 3, 4], [2, 6]])), kind: 'edge' })
  for (let i = 0; i < 20; i++) {
    const k = randInt(1, 4)
    const lists: number[][] = []
    for (let l = 0; l < k; l++) {
      const len = randInt(0, 5)
      const arr: number[] = []
      for (let x = 0; x < len; x++) arr.push(randInt(-20, 40))
      arr.sort((a, b) => a - b)
      lists.push(arr)
    }
    cases.push({ input: JSON.stringify(lists), expected: JSON.stringify(oracleMergeK(lists)), kind: 'random' })
  }
  return cases
}

function genMedian(): TestCase[] {
  const cases: TestCase[] = []
  const edges: [number[], number[]][] = [[[1], [2]], [[1, 3], [2]], [[1, 2], [3, 4]], [[0, 0], [0, 0]], [[], [5]]]
  for (const [a, b] of edges) cases.push({ input: JSON.stringify([a, b]), expected: pyFloat(oracleMedian(a, b)), kind: 'edge' })
  for (let i = 0; i < 20; i++) {
    const mk = () => {
      const len = randInt(0, 5)
      const arr: number[] = []
      for (let x = 0; x < len; x++) arr.push(randInt(-20, 40))
      return arr.sort((a, b) => a - b)
    }
    const a = mk()
    const b = mk()
    cases.push({ input: JSON.stringify([a, b]), expected: pyFloat(oracleMedian(a, b)), kind: 'random' })
  }
  return cases
}

function genRegex(): TestCase[] {
  const cases: TestCase[] = []
  const edges: [string, string][] = [['aa', 'a'], ['aa', 'aa'], ['ab', '.*'], ['aaa', 'a*'], ['abc', '.c'], ['', '.*']]
  for (const [s, p] of edges) cases.push({ input: JSON.stringify([s, p]), expected: JSON.stringify(oracleRegexMatch(s, p)), kind: 'edge' })
  const alphabet = 'ab'
  for (let i = 0; i < 20; i++) {
    const len = randInt(1, 6)
    let s = ''
    for (let k = 0; k < len; k++) s += alphabet[randInt(0, alphabet.length - 1)]
    const p = pick(['.*', 'a*', 'b*', '.a', 'a.b', 'ab'])
    cases.push({ input: JSON.stringify([s, p]), expected: JSON.stringify(oracleRegexMatch(s, p)), kind: 'random' })
  }
  return cases
}

const GENERATORS: Record<number, () => TestCase[]> = {
  1: genFizzBuzz,
  2: genTwoSum,
  3: genReverse,
  4: genPalindrome,
  5: genParentheses,
  6: genBinarySearch,
  7: genLongestSubstring,
  8: genMergeK,
  9: genMedian,
  10: genRegex,
}

async function main() {
  const pool = new Pool({ connectionString: config.database.url })
  let total = 0
  for (const challengeId of Object.keys(GENERATORS).map(Number)) {
    const cases = GENERATORS[challengeId]()
    for (const c of cases) {
      await pool.query(
        `INSERT INTO challenge_test_cases (challenge_id, input, expected_output, kind)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (challenge_id, input) DO UPDATE
           SET expected_output = EXCLUDED.expected_output, kind = EXCLUDED.kind`,
        [challengeId, c.input, c.expected, c.kind]
      )
    }
    total += cases.length
    console.log(`challenge ${challengeId}: ${cases.length} casos (upsert idempotente)`)
  }
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM challenge_test_cases')
  console.log(`TOTAL challenge_test_cases: ${rows[0].n} (gerados agora: ${total})`)
  await pool.end()
}

main().catch((e) => {
  console.error('ERRO FATAL:', e.message)
  process.exit(1)
})