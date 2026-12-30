class CrdtService {
  /**
   * Force save snapshot on the relay server
   * This ensures the current state is persisted when user switches challenges
   * NOTE: This calls the relay API handler which interacts with the Yjs relay
   */
  async forceSnapshotSave(sessionId: string, challengeId: string, contentType: string = 'code') {
    try {
      // Call the relay controller directly (not the Yjs relay)
      // The relay.routes handler will interact with the Yjs relay server
      const relayController = require('./relay.controller').default
      
      const result = await relayController.forceSnapshot(
        sessionId,
        challengeId,
        contentType
      )

      console.log(`[crdtService] ✅ Snapshot saved for ${sessionId}:${challengeId}:${contentType}`)
      return result
    } catch (err: any) {
      console.error(`[crdtService] ❌ Failed to save snapshot:`, err.message)
      // Don't throw - snapshot save failure shouldn't block UI
      return { success: false, error: err.message }
    }
  }

  /**
   * Seed do conteúdo base no relay (fonte da verdade), atômico.
   * Chamado pelo frontend ao abrir a sessão de um challenge novo.
   */
  async seedContent(
    sessionId: string,
    challengeId: number | string,
    contentType: string,
    language: string,
    content: string
  ) {
    try {
      const relayController = require('./relay.controller').default
      const result = await relayController.seedContent(sessionId, challengeId, contentType, language, content)
      console.log(`[crdtService] ✅ Seed processado para ${sessionId}:${challengeId}:${contentType}`)
      return result
    } catch (err: any) {
      console.error(`[crdtService] ❌ Falha no seed:`, err.message)
      return { seeded: false, error: err.message }
    }
  }
}

export default new CrdtService()
