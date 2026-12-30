import React, { useEffect, useState } from 'react'
import evaluationService, { EvalCase, TestExample } from '@/services/evaluation.service'
import { Challenge } from '@/types'
import '@/styles/Challenge.css'

interface ChallengeViewProps {
  challenge: Challenge | null
  sessionId?: string
  isInterviewer?: boolean
  onEdit?: (challenge: Challenge) => void
}

export const ChallengeView: React.FC<ChallengeViewProps> = ({ challenge, sessionId, isInterviewer = false, onEdit }) => {
  const [examples, setExamples] = useState<TestExample[]>([])
  const [evaluation, setEvaluation] = useState<EvalCase[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<number | null>(null)

  useEffect(() => {
    if (!challenge) {
      setExamples([])
      return
    }
    setEvaluation(null)
    setExpanded(null)
    setError(null)
    evaluationService
      .fetchExamples(challenge.id, 3)
      .then(setExamples)
      .catch(() => setExamples([]))
  }, [challenge?.id])

  if (!challenge) {
    return <div className="challenge-view">Nenhum desafio disponível</div>
  }

  const handleEvaluate = async () => {
    if (!sessionId) {
      setError('Sessão não encontrada — recarregue a página')
      return
    }
    setLoading(true)
    setError(null)
    try {
      const result = await evaluationService.evaluateChallenge(challenge.id, sessionId)
      setEvaluation(result)
      setExpanded(null)
    } catch (err: any) {
      setError(err.message || 'Erro ao avaliar')
    } finally {
      setLoading(false)
    }
  }

  const passedCount = evaluation ? evaluation.filter((c) => c.passed).length : 0

  return (
    <div className="challenge-view">
      <div className="challenge-header">
        <h2>{challenge.title}</h2>
        {isInterviewer && onEdit && (
          <button className="btn-secondary" onClick={() => onEdit(challenge)}>
            Editar
          </button>
        )}
      </div>
      <p className="challenge-description">{challenge.description}</p>

      <div className="challenge-examples">
        <div className="example">
          <h4>Entrada</h4>
          <pre>{examples[0]?.input ?? '(sem exemplos cadastrados)'}</pre>
        </div>
        <div className="example">
          <h4>Saída</h4>
          <pre>{examples[0]?.output ?? '(sem exemplos cadastrados)'}</pre>
        </div>
      </div>

      <div className="eval-actions">
        <button className="btn-primary" onClick={handleEvaluate} disabled={loading}>
          {loading ? 'Avaliando…' : 'Avaliar'}
        </button>
      </div>

      {error && <div className="error-message">{error}</div>}

      {evaluation && (
        <div className="eval-result">
          <div className="eval-score-bar">
            <div className="eval-score-track">
              <div
                className={`eval-score-fill ${passedCount === evaluation.length ? 'full' : ''}`}
                style={{ width: `${Math.round((passedCount / evaluation.length) * 100)}%` }}
              />
            </div>
            <span className="eval-score-text">
              {passedCount}/{evaluation.length} {passedCount === evaluation.length ? '✔ todos os casos passaram' : 'casos passaram'}
            </span>
          </div>

          <ul className="eval-case-list">
            {evaluation.map((c, idx) => (
              <li key={idx} className={`eval-case ${c.passed ? 'passed' : 'failed'}`}>
                <button
                  className="eval-case-header"
                  onClick={() => setExpanded(expanded === idx ? null : idx)}
                >
                  <span className="badge">{c.passed ? 'passou' : 'falhou'}</span>
                  <code className="eval-case-input">{c.input}</code>
                </button>
                {expanded === idx && (
                  <div className="eval-case-detail">
                    <div className="eval-case-field">
                      <span className="label">Esperado</span>
                      <pre>{c.expected}</pre>
                    </div>
                    <div className="eval-case-field">
                      <span className="label">Obtido</span>
                      <pre className={c.passed ? '' : 'mismatch'}>{c.actual}</pre>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

export default ChallengeView