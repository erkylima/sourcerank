import React, { useState, useEffect, useRef, useCallback } from 'react'
import { useParams } from 'react-router-dom'
import { ExecutionTerminal } from '@/components/Terminal/ExecutionTerminal'
import { CodeEditor } from '@/components/Editor/CodeEditor'
import ChallengeNavigator from '@/components/Challenge/ChallengeNavigator'
import { Challenge } from '@/types'
import { useUIStore } from '@/stores/useUIStore'
import apiService from '@/services/api'
import { executionService } from '@/services/execution.service'
import evaluationService, { TestExample, EvalCase } from '@/services/evaluation.service'
import '@/styles/Interview.css'

interface InterviewPageProps {
  role: 'interviewer' | 'interviewee'
  showChallengeNavigator?: boolean
  showExecutionTerminal?: boolean
}

/**
 * Simplified Interview Page with new architecture
 * Uses Zustand for UI state + TanStack Query for server state (via CodeEditor)
 */
export const InterviewPage: React.FC<InterviewPageProps> = ({
  role,
  showChallengeNavigator = true,
  showExecutionTerminal = true,
}) => {
  const { sessionId } = useParams<{ sessionId: string }>()
  
  // UI State from Zustand
  const { currentChallengeIndex, setCurrentChallengeIndex } = useUIStore()
  
  // Refs to control CodeEditor functions
  const updateLanguageRef = useRef<((lang: string) => void) | null>(null)
  const updateContentRef = useRef<((content: string) => void) | null>(null)
  const currentCodeRef = useRef<string>('')
  const currentStartedRef = useRef<boolean>(false)
  // Track listeners for each execution to prevent duplicates
  const executionListenersRef = useRef<Map<string, { handleLog: any; handleCompleted: any }>>(new Map())
  // Debounce UX do Execute (a dedupe real é server-side via Redis SETNX)
  const lastExecuteAtRef = useRef<number>(0)
  
  // Local state
  const [challenges, setChallenges] = useState<Challenge[]>([])
  const [language, setLanguage] = useState('python')
  const [logs, setLogs] = useState('')
  const [isExecuting, setIsExecuting] = useState(false)
  const [examples, setExamples] = useState<TestExample[]>([])
  const [stdin, setStdin] = useState('')
  const [runs, setRuns] = useState<{ input: string; output: string; ok: boolean }[]>([])
  const lastInputRef = useRef<string>('')
  const logsRef = useRef<string>('')
  // Avaliação (card separado no fim da coluna direita, como no mockup)
  const [evaluation, setEvaluation] = useState<EvalCase[] | null>(null)
  const [evaluating, setEvaluating] = useState(false)
  const [evalError, setEvalError] = useState<string | null>(null)
  const [selectedCase, setSelectedCase] = useState<number | null>(null)

  // Get current challenge from state
  const currentChallenge = challenges[currentChallengeIndex] || null

  useEffect(() => {
    setEvaluation(null)
    setEvalError(null)
    setSelectedCase(null)
    if (!currentChallenge) {
      setExamples([])
      return
    }
    evaluationService
      .fetchExamples(currentChallenge.id, 5)
      .then(setExamples)
      .catch(() => setExamples([]))
  }, [currentChallenge?.id])

  // Load challenges AND recover/initialize current challenge
  useEffect(() => {
    const load = async () => {
      try {
        console.log('[InterviewPage] Loading challenges and current challenge state...')
        
        // 1. Load all challenges
        const challengeResponse = await apiService.getChallenges()
        const loadedChallenges = challengeResponse.data.challenges || []
        setChallenges(loadedChallenges)
        console.log('[InterviewPage] Loaded challenges:', loadedChallenges.length)
        
        if (loadedChallenges.length === 0 || !sessionId) return
        
        // 2. Get current challenge from database
        const sessionResponse = await apiService.getSession(sessionId)
        const dbCurrentChallengeId = sessionResponse.data.session.current_challenge_id
        
        console.log('[InterviewPage] DB response:', sessionResponse.data)
        console.log('[InterviewPage] DB current_challenge_id:', dbCurrentChallengeId)
        
        if (dbCurrentChallengeId) {
          // Has saved challenge - use it
          const challengeIndex = loadedChallenges.findIndex(c => c.id === dbCurrentChallengeId)
          if (challengeIndex !== -1) {
            console.log('[InterviewPage] Using saved challenge, index:', challengeIndex)
            setCurrentChallengeIndex(challengeIndex)
          } else {
            // Saved challenge not found, default to first
            console.log('[InterviewPage] Saved challenge not found, defaulting to 0')
            setCurrentChallengeIndex(0)
          }
        } else {
          // No saved challenge - save first one
          const firstChallenge = loadedChallenges[0]
          console.log('[InterviewPage] No saved challenge, saving first:', firstChallenge.id)
          await apiService.updateSessionChallenge(sessionId, firstChallenge.id)
          setCurrentChallengeIndex(0)
        }
      } catch (err) {
        console.error('[InterviewPage] Error loading challenges:', err)
        setCurrentChallengeIndex(0)
      }
    }
    
    load()
  }, [sessionId])

  // Recover preferred language on mount/sessionId or challenge change (unified)
  useEffect(() => {
    if (!sessionId) return

    const recoverLanguage = async () => {
      try {
        console.log('[InterviewPage] Recovering preferred language from session...')
        const lang = await apiService.getPreferredLanguage(sessionId)
        console.log('[InterviewPage] ✅ Recovered language:', lang)
        setLanguage(lang)
      } catch (err) {
        console.error('[InterviewPage] Error recovering language:', err)
        // Keep current language as fallback
      }
    }

    recoverLanguage()
  }, [sessionId, currentChallenge?.id])

  // Join session room
  useEffect(() => {
    if (!sessionId) return

    const socket = executionService.connect()
    if (!socket) return

    socket.emit('join-session', sessionId)

    return () => {
      socket.emit('leave-session', sessionId)
    }
  }, [sessionId])

  // Listen for challenge navigation from peers
  useEffect(() => {
    if (!sessionId) return

    const socket = executionService.connect()
    if (!socket) return

    const handleChallengeChange = (payload: any) => {
      if (payload.index !== undefined && payload.index < challenges.length) {
        setCurrentChallengeIndex(payload.index)
        setLogs('')
      }
    }

    const handleLanguageChange = (payload: any) => {
      if (payload.language) {
        console.log('[InterviewPage] 📥 Received language change from peer:', payload.language)
        setLanguage(payload.language)
        
        // Update language - hook will reload content for this language
        if (updateLanguageRef.current) {
          updateLanguageRef.current(payload.language)
        }
      }
    }

    socket.on(`session-challenge-changed-${sessionId}`, handleChallengeChange)
    socket.on(`session-language-changed-${sessionId}`, handleLanguageChange)

    return () => {
      socket.off(`session-challenge-changed-${sessionId}`, handleChallengeChange)
      socket.off(`session-language-changed-${sessionId}`, handleLanguageChange)
    }
  }, [sessionId, challenges.length, setCurrentChallengeIndex])

  // Setup execution logging - synchronized across all clients
  useEffect(() => {
    if (!sessionId) return

    const socket = executionService.connect()
    if (!socket) return

    const handleExecutionStarted = (payload: any) => {
      const { executionId } = payload

      console.log('[InterviewPage] 🚀 Execution started:', executionId)

      // Limpa o log para todos os usuários ao iniciar execução
      setLogs('')

      // Check if we already have listeners for this execution
      if (executionListenersRef.current.has(executionId)) {
        console.log('[InterviewPage] Listeners already registered for execution:', executionId)
        return
      }

      socket.emit('join-execution', executionId)

      // Create handlers for this specific execution
      const handleLog = (logPayload: any) => {
        const message = logPayload.message || logPayload.data || ''
        console.log('[InterviewPage] 📝 Log received for execution', executionId, ':', message)
        logsRef.current += message + '\n'
        setLogs((prev) => prev + message + '\n')
      }

      const handleCompleted = () => {
        console.log('[InterviewPage] ✅ Execution completed:', executionId)
        setIsExecuting(false)
        const output = logsRef.current.trim()
        const ok = !/erro|error|traceback|exception/i.test(output)
        setRuns((prev) => [...prev.slice(-4), { input: lastInputRef.current, output, ok }])

        // Clean up listeners for this execution
        const listeners = executionListenersRef.current.get(executionId)
        if (listeners) {
          socket.off(`execution-log-${executionId}`, listeners.handleLog)
          socket.off(`execution-completed-${executionId}`, listeners.handleCompleted)
        }
        executionListenersRef.current.delete(executionId)

        socket.emit('leave-execution', executionId)
      }

      // Store references to allow cleanup
      executionListenersRef.current.set(executionId, { handleLog, handleCompleted })

      // Register listeners
      socket.on(`execution-log-${executionId}`, handleLog)
      socket.on(`execution-completed-${executionId}`, handleCompleted)
    }

    socket.on(`session-execution-started-${sessionId}`, handleExecutionStarted)

    return () => {
      // Cleanup all listeners
      socket.off(`session-execution-started-${sessionId}`, handleExecutionStarted)
      
      // Remove all execution listeners
      executionListenersRef.current.forEach((listeners, executionId) => {
        socket.off(`execution-log-${executionId}`, listeners.handleLog)
        socket.off(`execution-completed-${executionId}`, listeners.handleCompleted)
      })
      executionListenersRef.current.clear()
    }
  }, [sessionId])

  // Handle language change with starter logic
  const handleLanguageChange = useCallback((newLanguage: string) => {
    console.log('[InterviewPage] 🔄 Language change:', { from: language, to: newLanguage })
    
    const previousLanguage = language
    const previousContent = currentCodeRef.current

    setLanguage(newLanguage)
    
    // Recover content for new language from BD (will auto-load starter if not exists)
    if (sessionId && currentChallenge) {
      console.log('[InterviewPage] 📥 Loading content for new language:', newLanguage)
      apiService.getChallengeContent(sessionId, currentChallenge.id, newLanguage)
        .then(response => {
          console.log('[InterviewPage] ✅ Loaded content for language:', { language: newLanguage, length: response.data.content.length })
          // CodeEditor hook will automatically use this when language changes in queryKey
        })
        .catch(err => {
          console.error('[InterviewPage] Failed to load content for new language:', err)
        })
    }

    // Update language - hook will reload content for this language
    // If no content exists for this language → CodeEditor auto-applies starter
    if (updateLanguageRef.current) {
      updateLanguageRef.current(newLanguage)
    }

    // Save preferred language to session
    if (sessionId) {
      apiService.updatePreferredLanguage(sessionId, newLanguage).catch(err => {
        console.error('[InterviewPage] Failed to save preferred language:', err)
      })
    }

    // Persist content with history (language switch scenario)
    // Only persist if user actually wrote something (not just starter)
    if (sessionId && currentChallenge && previousContent && previousContent.trim() !== '' && currentStartedRef.current) {
      console.log('[InterviewPage] 💾 Persisting language switch:', { from: previousLanguage, to: newLanguage })
      apiService.persistContent(
        sessionId,
        String(currentChallenge.id),
        previousContent,  // Save old language content
        previousLanguage, // In old language
      ).catch(err => {
        console.error('[InterviewPage] Failed to persist language change:', err)
      })
    } else {
      console.log('[InterviewPage] ⏭️ Skipping persist (no real content):', { 
        hasContent: !!previousContent, 
        isNotEmpty: previousContent?.trim() !== '', 
        started: currentStartedRef.current 
      })
    }
    
    // Broadcast to peers
    const socket = executionService.connect()
    if (socket && sessionId) {
      socket.emit(`session-language-changed-${sessionId}`, { language: newLanguage })
    }
  }, [language, sessionId, currentChallenge])

  const handleNavigate = (newIndex: number) => {
    if (newIndex < 0 || newIndex >= challenges.length) return

    // Persist current challenge content BEFORE navigating (using current language)
    // Only persist if user actually wrote something (not just starter)
    if (sessionId && currentChallenge && currentCodeRef.current && currentCodeRef.current.trim() !== '' && currentStartedRef.current) {
      console.log('[InterviewPage] 📸 Persisting challenge before navigate:', currentChallenge.id)
      apiService.persistContent(
        sessionId,
        String(currentChallenge.id),
        currentCodeRef.current, // Save current content
        language                // With current language
      ).catch(err => {
        console.error('[InterviewPage] Failed to persist before navigate:', err)
      })
    }

    // Force save current challenge content before navigating
    if (updateContentRef.current && currentCodeRef.current && sessionId && currentChallenge) {
      console.log('[InterviewPage] 💾 Force saving before navigate:', currentChallenge.id)
      updateContentRef.current(currentCodeRef.current)
    }

    // Update current challenge in database for persistence on page reload
    const newChallenge = challenges[newIndex]
    if (newChallenge && sessionId) {
      // Recover preferred language for new challenge
      apiService.getPreferredLanguage(sessionId).then(lang => {
        console.log('[InterviewPage] 🔄 Recovered language for new challenge:', lang)
        setLanguage(lang)
      }).catch(err => {
        console.error('[InterviewPage] Failed to recover language:', err)
      })

      console.log('[InterviewPage] 📌 Updating current challenge in DB:', newChallenge.id)
      apiService.updateSessionChallenge(sessionId, newChallenge.id).catch(err => {
        console.error('[InterviewPage] Failed to update session challenge:', err)
      })
    }

    setCurrentChallengeIndex(newIndex)
    setLogs('')

    // Broadcast to peers
    const socket = executionService.connect()
    if (socket && sessionId) {
      socket.emit(`session-challenge-changed-${sessionId}`, { index: newIndex })
    }
  }

  const handleExecute = async (inputOverride?: string) => {
    if (!sessionId || !currentChallenge) return
    const now = Date.now()
    if (now - lastExecuteAtRef.current < 500) return
    lastExecuteAtRef.current = now

    const input = inputOverride ?? stdin
    lastInputRef.current = input
    setIsExecuting(true)
    setLogs('')
    logsRef.current = ''

    try {
      const response = await apiService.runCode(
        language,
        currentCodeRef.current, // Use code from ref
        sessionId,
        String(currentChallenge.id),
        input
      )
      // O listener será registrado pelo useEffect principal via evento 'session-execution-started-{sessionId}'
      // Apenas dispara a execução e deixa o controle dos logs para o efeito
    } catch (err) {
      setLogs(`Erro: ${err}\n`)
      setIsExecuting(false)
    }
  }

  const handleEvaluate = async () => {
    if (!sessionId || !currentChallenge || evaluating) return
    setEvaluating(true)
    setEvalError(null)
    setSelectedCase(null)
    try {
      const result = await evaluationService.evaluateChallenge(currentChallenge.id, sessionId)
      setEvaluation(result)
    } catch (err) {
      setEvalError(err instanceof Error ? err.message : String(err))
    } finally {
      setEvaluating(false)
    }
  }

  return (
    <div className="interview-page">
      {showChallengeNavigator && (
        <div className="sidebar">
          <ChallengeNavigator
            challenges={challenges}
            currentIndex={currentChallengeIndex}
            onNext={() => handleNavigate(currentChallengeIndex + 1)}
            onPrevious={() => handleNavigate(currentChallengeIndex - 1)}
            onSelect={handleNavigate}
            canAdvance={true}
          />
        </div>
      )}

      <div className="main-content">
        <div className="header">
          <div className="role-info">
            <h1>{role === 'interviewer' ? 'Entrevistador' : 'Candidato'}</h1>
          </div>
        </div>
        <div className="main-content-vertical-split">
          <div className="vertical-split-grid">
            <div className="vertical-split-code">
              {currentChallenge ? (
                <CodeEditor
                  sessionId={sessionId}
                  challengeId={currentChallenge.id}
                  language={language}
                  onLanguageChange={setLanguage}
                  onUpdateLanguageRef={(fn) => { updateLanguageRef.current = fn }}
                  onUpdateContentRef={(fn) => { updateContentRef.current = fn }}
                  onContentChange={(content) => { currentCodeRef.current = content }}
                  onStartedChange={(started) => { currentStartedRef.current = started }}
                />
              ) : (
                <div className="editor-loading">Loading challenge...</div>
              )}
            </div>
            <div className="vertical-split-right">
              {currentChallenge ? (
                <div className="exec-panel">
                  <div className="exec-head">
                    <h2 className="exec-title">{currentChallenge.title}</h2>
                    <div className="exec-controls">
                      <button className="btn-ghost" onClick={() => handleNavigate(currentChallengeIndex - 1)} disabled={currentChallengeIndex === 0}>
                        ← Anterior
                      </button>
                      <span className="progress">{currentChallengeIndex + 1} / {challenges.length}</span>
                      <button className="btn-ghost" onClick={() => handleNavigate(currentChallengeIndex + 1)} disabled={currentChallengeIndex === challenges.length - 1}>
                        Próximo →
                      </button>
                      <select className="lang-select" value={language} onChange={(e) => handleLanguageChange(e.target.value)}>
                        <option value="python">Python</option>
                        <option value="javascript">JavaScript</option>
                        <option value="typescript">TypeScript</option>
                        <option value="java">Java</option>
                        <option value="go">Go</option>
                        <option value="csharp">C#</option>
                      </select>
                      {showExecutionTerminal && (
                        <button className="btn-run" onClick={() => handleExecute()} disabled={isExecuting}>
                          {isExecuting ? 'Executando…' : 'Executar · 1 run'}
                        </button>
                      )}
                      <button className="btn-eval" onClick={handleEvaluate} disabled={evaluating}>
                        {evaluating ? 'Avaliando…' : `Avaliar${evaluation ? ` · ${evaluation.length} casos` : ''}`}
                      </button>
                    </div>
                  </div>
                  <p className="exec-desc">{currentChallenge.description}</p>
                  <div className="hint">Executar roda com o input abaixo · Avaliar roda a massa inteira.</div>
                  <label className="stdin-label">Input (stdin)</label>
                  <textarea className="stdin" value={stdin} onChange={(e) => setStdin(e.target.value)} rows={1} />
                  <div className="chips">
                    {examples.slice(0, 5).map((ex, i) => (
                      <button key={i} className="chip" onClick={() => handleExecute(ex.input)}>{ex.input}</button>
                    ))}
                  </div>
                  <div className="results">
                    {runs.map((r, i) => (
                      <div key={i} className="rtab">
                        <span className={`badge ${r.ok ? '' : 'bad'}`}>{r.ok ? 'ok' : 'erro'}</span>
                        <span className="io">in: {r.input} → {r.output || '(sem saída)'}</span>
                      </div>
                    ))}
                  </div>
                  <div className="tag">Execução manual</div>
                  {showExecutionTerminal && (
                    <div className="term">
                      <ExecutionTerminal logs={logs} isExecuting={isExecuting} />
                    </div>
                  )}
                </div>
              ) : (
                <div className="editor-loading">Loading challenge...</div>
              )}

              {/* Card de avaliação — último item da coluna direita (como no mockup) */}
              {evaluating && (
                <div className="eval-skeleton">
                  <span>Avaliando contra a massa de testes…</span>
                  <div className="eval-skeleton-bar" />
                </div>
              )}
              {evalError && (
                <div className="eval-result">
                  <span style={{ color: 'var(--danger, #e5484d)', fontSize: 13 }}>{evalError}</span>
                </div>
              )}
              {evaluation && (() => {
                const total = evaluation.length
                const passed = evaluation.filter(c => c.passed).length
                const pct = total ? Math.round((passed / total) * 100) : 0
                const full = total > 0 && passed === total
                const r = 26
                const circ = 2 * Math.PI * r
                const sel = selectedCase !== null ? evaluation[selectedCase] : null
                return (
                  <div className={`eval-result ${full ? 'full' : ''}`}>
                    <div className="eval-title">Avaliação</div>
                    <div className="eval-summary">
                      <svg width="64" height="64" viewBox="0 0 64 64">
                        <circle cx="32" cy="32" r={r} fill="none" stroke="var(--bg-tertiary)" strokeWidth="6" />
                        <circle
                          cx="32"
                          cy="32"
                          r={r}
                          fill="none"
                          stroke={full ? 'var(--success, #30a46c)' : 'var(--primary)'}
                          strokeWidth="6"
                          strokeLinecap="round"
                          strokeDasharray={`${(pct / 100) * circ} ${circ}`}
                          transform="rotate(-90 32 32)"
                        />
                        <text x="32" y="37" textAnchor="middle" className="eval-ring-text">{pct}%</text>
                      </svg>
                      <div className="eval-summary-text">
                        <strong>{passed}/{total} casos · {pct}%</strong>
                        <span>
                          {full
                            ? '🎉 Massa toda verde — implementação aprovada!'
                            : 'Toque um ponto para inspecionar o caso'}
                        </span>
                      </div>
                    </div>
                    <div className="eval-dots">
                      {evaluation.map((c, i) => (
                        <button
                          key={i}
                          className={`eval-dot ${c.passed ? 'pass' : 'fail'}`}
                          style={{ '--i': i } as React.CSSProperties}
                          title={c.passed ? 'passou' : 'falhou'}
                          onClick={() => setSelectedCase(i)}
                        />
                      ))}
                    </div>
                    {sel && (
                      <div className="eval-case-detail">
                        <div className="eval-case-field">
                          <div className="label">Input</div>
                          <pre>{sel.input || '(sem stdin)'}</pre>
                        </div>
                        <div className="eval-case-field">
                          <div className="label">Esperado</div>
                          <pre>{sel.expected}</pre>
                        </div>
                        <div className="eval-case-field">
                          <div className="label">Obtido</div>
                          <pre className={sel.passed ? '' : 'mismatch'}>{sel.actual}</pre>
                        </div>
                      </div>
                    )}
                  </div>
                )
              })()}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export default InterviewPage
