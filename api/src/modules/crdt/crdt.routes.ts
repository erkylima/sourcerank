import { Router, Request, Response } from 'express'
import { authenticateToken } from '../../middlewares/auth.middleware'
import crdtService from './crdt.service'

const router = Router()

/**
 * POST /crdt/snapshot
 * Force save snapshot for a specific challenge/session combination
 * Called when user switches challenges to ensure state persistence
 */
router.post('/snapshot', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { sessionId, challengeId, contentType } = req.body

    if (!sessionId || !challengeId) {
      res.status(400).json({ error: 'Missing sessionId or challengeId' })
      return
    }

    console.log('[CRDT] Force save snapshot:', { sessionId, challengeId, contentType })
    const result = await crdtService.forceSnapshotSave(sessionId, challengeId, contentType || 'code')

    res.json({ success: true, result })
  } catch (err: any) {
    console.error('[CRDT] Error forcing snapshot:', err)
    res.status(500).json({ error: err.message })
  }
})

/**
 * POST /crdt/seed
 * Seed atômico do conteúdo base no relay (fonte da verdade).
 * Só insere se o doc do relay estiver vazio — dois clientes que pedem
 * seed simultaneamente (troca de challenge) não duplicam o código.
 */
router.post('/seed', authenticateToken, async (req: Request, res: Response) => {
  try {
    const { sessionId, challengeId, contentType, language, content } = req.body

    if (!sessionId || !challengeId || typeof content !== 'string') {
      res.status(400).json({ error: 'Missing sessionId, challengeId or content' })
      return
    }

    console.log('[CRDT] Seed request:', { sessionId, challengeId, contentType, language })
    const result = await crdtService.seedContent(
      sessionId,
      challengeId,
      contentType || 'code',
      language || 'python',
      content
    )

    res.json(result)
  } catch (err: any) {
    console.error('[CRDT] Error seeding:', err)
    res.status(500).json({ error: err.message })
  }
})

export default router
