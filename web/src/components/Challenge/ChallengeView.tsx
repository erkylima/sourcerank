import React, { useEffect, useState } from 'react'
import evaluationService, { TestExample } from '@/services/evaluation.service'
import { Challenge } from '@/types'
import '@/styles/Challenge.css'

interface ChallengeViewProps {
  challenge: Challenge | null
  sessionId?: string
  isInterviewer?: boolean
  onEdit?: (challenge: Challenge) => void
  onEvaluate?: () => void
  evaluating?: boolean
}

export const ChallengeView: React.FC<ChallengeViewProps> = ({ challenge, sessionId, isInterviewer = false, onEdit, onEvaluate, evaluating }) => {
  const [examples, setExamples] = useState<TestExample[]>([])

  useEffect(() => {
    if (!challenge) {
      setExamples([])
      return
    }
    evaluationService
      .fetchExamples(challenge.id, 3)
      .then(setExamples)
      .catch(() => setExamples([]))
  }, [challenge?.id])

  if (!challenge) {
    return <div className="challenge-view">Nenhum desafio disponível</div>
  }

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
        <button className="btn-primary" onClick={onEvaluate} disabled={evaluating}>
          {evaluating ? 'Avaliando…' : 'Avaliar'}
        </button>
      </div>
    </div>
  )
}

export default ChallengeView