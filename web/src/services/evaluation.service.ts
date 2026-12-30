const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000'

export interface TestExample {
  input: string
  output: string
}

export interface EvalCase {
  input: string
  expected: string
  actual: string
  passed: boolean
}

export const evaluationService = {
  async fetchExamples(challengeId: number, limit = 5): Promise<TestExample[]> {
    const res = await fetch(`${API_URL}/challenges/${challengeId}/examples?limit=${limit}`)
    if (!res.ok) throw new Error('Falha ao carregar exemplos do desafio')
    const data = await res.json()
    return data.examples
  },

  async evaluateChallenge(challengeId: number, sessionId: string): Promise<EvalCase[]> {
    const res = await fetch(`${API_URL}/challenges/${challengeId}/evaluate?sessionId=${sessionId}`)
    const data = await res.json().catch(() => null)
    if (res.status === 400) {
      const msg = data?.error || 'Salve o código antes de avaliar'
      throw new Error(msg)
    }
    if (res.status === 409) throw new Error(data?.error || 'Avaliação em andamento — aguarde e tente novamente')
    if (!res.ok) throw new Error(`Erro ao avaliar (HTTP ${res.status})`)
    return data.evaluation
  }
}

export default evaluationService