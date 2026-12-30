import { createHash } from 'node:crypto'
import { query } from '../../config/database'
import { getRedis } from '../../config/redis'
import axios from 'axios'
import config from '../../config/env'

export interface ChallengeEvaluationResult {
  input: string
  expected: string
  actual: string
  passed: boolean
}

/**
 * Executa o code_example do challenge para cada input_example e compara com o expected_output.
 * Retorna relatório de avaliação por caso de teste.
 */
export async function evaluateChallenge(challengeId: number, sessionId: string): Promise<ChallengeEvaluationResult[]> {
  // Busca código e linguagem do candidato na session_challenge_content
  const contentRes = await query(
    'SELECT content, language FROM session_challenge_content WHERE session_id = $1 AND challenge_id = $2 AND content_type = $3 LIMIT 1',
    [sessionId, challengeId, 'code']
  )
  
  let candidateCode: string
  let candidateLang: string
  
  if (contentRes.rows.length === 0) {
    console.warn(`[evaluateChallenge] ⚠️ Código do candidato não encontrado para session ${sessionId}/challenge ${challengeId}. Tentando fallback...`)
    
    // Fallback: tentar obter do histórico de conteúdo
    const historyRes = await query(
      'SELECT content, language FROM session_challenge_content_history WHERE session_id = $1 AND challenge_id = $2 AND content_type = $3 ORDER BY updated_at DESC LIMIT 1',
      [sessionId, challengeId, 'code']
    )
    
    if (historyRes.rows.length > 0) {
      console.log('[evaluateChallenge] ✅ Código encontrado no histórico')
      candidateCode = historyRes.rows[0].content
      candidateLang = historyRes.rows[0].language
    } else {
      throw new Error('Código do candidato não encontrado para esta sessão/desafio. Salve o código antes de avaliar.')
    }
  } else {
    candidateCode = contentRes.rows[0].content
    candidateLang = contentRes.rows[0].language
  }

  // Idempotência (opção B): cache do resultado por (session, challenge, código).
  // Re-clique devolve o cache sem re-executar; clique concorrente aguarda o em andamento.
  const hash = createHash('sha256').update(`${sessionId}|${challengeId}|${candidateCode}|${candidateLang}`).digest('hex')
  const key = `idem:eval:${hash}`
  let cached: string | null = null
  try { cached = await getRedis().get(key) } catch (err: any) { console.warn('[idem:eval] redis indisponível:', err.message) }
  if (cached && cached !== 'processing') return JSON.parse(cached)

  let acquired = false
  try { acquired = !!(await getRedis().set(key, 'processing', 'EX', 300, 'NX')) } catch { /* redis off → segue sem lock */ }
  if (!acquired && cached === 'processing') {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 500))
      try {
        const c = await getRedis().get(key)
        if (c && c !== 'processing') return JSON.parse(c)
      } catch { break }
    }
    throw new Error('Avaliação em andamento — aguarde e tente novamente')
  }

  // Massa de dados: challenge_test_cases (gerador oracle); fallback: exemplos legados
  const caseRes = await query('SELECT input AS input_example, expected_output FROM challenge_test_cases WHERE challenge_id = $1', [challengeId])
  let cases = caseRes.rows
  if (cases.length === 0) {
    const evalRes = await query('SELECT input_example, expected_output FROM challenges_evaluations WHERE challenge_id = $1', [challengeId])
    cases = evalRes.rows
  }
  console.log(`[evaluateChallenge] avaliando ${cases.length} casos (concorrência 5)`)

  // Lote paralelo (concorrência 5) — cada caso cria execução com source='evaluation'
  const results: ChallengeEvaluationResult[] = []
  const CONCURRENCY = 5
  try {
    for (let i = 0; i < cases.length; i += CONCURRENCY) {
      const chunk = cases.slice(i, i + CONCURRENCY)
      const chunkResults = await Promise.all(chunk.map(async (test) => {
        const executionId = await createExecutionRecordWithSession(sessionId, candidateLang, candidateCode)
        const actualOutput = await executeInSandboxWithId(candidateCode, test.input_example, candidateLang, executionId)
        const passed = actualOutput.trim() === test.expected_output.trim()
        return { input: test.input_example, expected: test.expected_output, actual: actualOutput, passed }
      }))
      results.push(...chunkResults)
    }
    try { await getRedis().set(key, JSON.stringify(results), 'EX', 300) } catch { /* best-effort */ }
    return results
  } catch (err) {
    try { await getRedis().del(key) } catch { /* best-effort */ }
    throw err
  }
// --- Fim do arquivo ---

/**
 * Simula execução do code_example para fins de estrutura (substituir por executor real).
 */
// Cria registro de execução na tabela executions e retorna o UUID
// Cria registro de execução na tabela executions com sessionId real
async function createExecutionRecordWithSession(sessionId: string, language: string, code: string): Promise<string> {
  const result = await query(
    `INSERT INTO executions (session_id, language, code, status, source) VALUES ($1, $2, $3, $4, 'evaluation') RETURNING id`,
    [sessionId, language, code, 'pending']
  )
  return result.rows[0].id
}

// Executa o runner usando o UUID gerado
async function executeInSandboxWithId(code: string, input: string, language: string, executionId: string): Promise<string> {
  try {
    let inputToSend = input
    console.log('[evaluateChallenge] Input recebido do banco:', input)
    console.log('[evaluateChallenge] Código do candidato:', code.substring(0, 100) + '...')
    
    // Input vazio é um caso de teste legítimo (edge); só normaliza null/undefined
    if (inputToSend === null || inputToSend === undefined) {
      console.warn('[evaluateChallenge] Input ausente! Normalizando para string vazia.')
      inputToSend = ''
    }

    // Não manipular o código - ele já deve estar pronto para receber input via stdin
    // O código do candidato já deve ter a lógica de ler de sys.stdin

    console.log('[evaluateChallenge] Enviando para runner:', {
      executionId,
      language,
      codeLength: code.length,
      input: inputToSend,
      timeout: 10000
    })

    await axios.post(`${config.runner.url}/execute`, {
      executionId,
      language,
      code,
      timeout: 10000,
      input: inputToSend // runner deve aceitar input como stdin
    })
    console.log('[evaluateChallenge] Requisição enviada ao runner com sucesso para executionId:', executionId)

    // Polling para buscar resultado consultando o banco de dados
    // O runner reporta o resultado ao backend via POST /executions/:id/report
    const maxAttempts = 40
    const delayMs = 250
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        // Consultar execução diretamente no banco de dados
        const res = await query('SELECT status, output, error FROM executions WHERE id = $1', [executionId])
        if (res.rows.length > 0) {
          const execution = res.rows[0]
          console.log(`[evaluateChallenge] Tentativa ${attempt + 1}/${maxAttempts}: status=${execution.status}`)
          
          if (execution.status === 'completed') {
            console.log(`[evaluateChallenge] Execução completada! output: ${execution.output}`)
            return execution.output || ''
          }
          if (execution.status === 'failed') {
            console.log(`[evaluateChallenge] Execução falhou! error: ${execution.error}`)
            return execution.error || 'Erro na execução'
          }
        }
      } catch (err: any) {
        console.log(`[evaluateChallenge] Tentativa ${attempt + 1}/${maxAttempts}: Erro ao consultar execução (${err.message})`)
      }
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
    console.error(`[evaluateChallenge] Timeout após ${maxAttempts} tentativas para executionId: ${executionId}`)
    return 'Timeout ao obter resultado do runner'
  } catch (err: any) {
    console.error(`[evaluateChallenge] Erro ao executar: ${err.message}`)
    return `Erro: ${err.message}`
  }
}
}
