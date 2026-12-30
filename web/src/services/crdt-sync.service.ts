import * as Y from 'yjs'
import authService from './auth.service'

type UpdateCallback = (content: string, language: string) => void

interface CrdtConnection {
  doc: Y.Doc
  ytext: Y.Text
  ymeta: Y.Map<any>
  ws: WebSocket | null
  wsUrl: URL
  unsubscribe: () => void
  disposed: boolean
  contentHandler: () => void
  docUpdateHandler: (update: Uint8Array, origin?: string) => void
  sessionId: string
  challengeId: string
  contentType: string
  language: string
  seedContent?: string
  seedAttempts: number
  seeded: boolean
}

/**
 * CRDT Sync Service - Transport layer for real-time sync
 * Mantém uma conexão WebSocket por chave (sessão:desafio:tipo:linguagem),
 * com reconexão automática com backoff exponencial.
 */
class CrdtSyncService {
  private connections = new Map<string, CrdtConnection>()
  private reconnectAttempts = new Map<string, number>()
  private maxReconnectAttempts = 5
  private reconnectDelay = 1000 // base para backoff exponencial

  /**
   * Subscribe to CRDT updates for a challenge with specific language
   * Returns unsubscribe function
   */
  subscribe(
    sessionId: string,
    challengeId: string,
    contentType: string,
    language: string,
    onUpdate: UpdateCallback,
    seedContent?: string
  ): () => void {
    const key = `${sessionId}:${challengeId}:${contentType}:${language}`

    // Reuse existing connection if available
    const existing = this.connections.get(key)
    if (existing) {
      return existing.unsubscribe
    }

    // Create Y.Doc
    const doc = new Y.Doc()
    const ytext = doc.getText('content')
    const ymeta = doc.getMap('meta')

    const handleContentUpdate = () => {
      const content = ytext.toString()
      const currentLanguage = (ymeta.get('language') as string) || 'python'
      onUpdate(content, currentLanguage)
    }
    ytext.observe(handleContentUpdate)
    ymeta.observe(handleContentUpdate)

    // Build relay URL via API proxy
    const token = authService.getToken() || ''
    const apiUrl = import.meta.env.VITE_API_URL || 'http://localhost:4000'
    const protocol = apiUrl.startsWith('https:') ? 'wss:' : 'ws:'
    const host = apiUrl.replace(/^https?:\/\//, '')
    const wsUrl = new URL(`${protocol}//${host}/yjs`)
    wsUrl.searchParams.set('sessionId', sessionId)
    wsUrl.searchParams.set('challengeId', challengeId)
    wsUrl.searchParams.set('contentType', contentType)
    wsUrl.searchParams.set('language', language)
    wsUrl.searchParams.set('token', token)

    // Publish local changes to relay
    const handleDocUpdate = (update: Uint8Array, origin?: string) => {
      if (origin === 'relay') return // don't echo relay updates
      const ws = connection.ws
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(update)
      }
    }

    const connection: CrdtConnection = {
      doc,
      ytext,
      ymeta,
      ws: null,
      wsUrl,
      disposed: false,
      unsubscribe: () => this.dispose(key),
      contentHandler: handleContentUpdate,
      docUpdateHandler: handleDocUpdate,
      sessionId,
      challengeId,
      contentType,
      language,
      seedContent,
      seedAttempts: 0,
      seeded: false,
    }
    this.connections.set(key, connection)

    doc.on('update', handleDocUpdate)

    this.connect(key, connection)

    // Seed atômico no servidor (relay = fonte da verdade). O relay recusa
    // seeds redundantes, então clientes simultâneos na troca de challenge
    // não duplicam o código.
    this.seedViaApi(connection)

    return connection.unsubscribe
  }

  /**
   * Pede ao API /crdt/seed o seed do conteúdo base. O relay só insere se o
   * doc estiver vazio (check-then-insert atômico no processo do relay).
   * Com retry curto para resililiar contra falha transitória.
   */
  private seedViaApi(conn: CrdtConnection): void {
    if (conn.seeded || !conn.seedContent || conn.seedAttempts >= 3) return
    conn.seedAttempts += 1

    const token = authService.getToken() || ''
    const apiUrl = import.meta.env.VITE_API_URL || 'http://localhost:4000'

    fetch(`${apiUrl}/crdt/seed`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        sessionId: conn.sessionId,
        challengeId: conn.challengeId,
        contentType: conn.contentType,
        language: conn.language,
        content: conn.seedContent,
      }),
    })
      .then((r) => r.json())
      .then((data) => {
        conn.seeded = true
        console.log('[CrdtSyncService] Seed via API:', data)
      })
      .catch((err) => {
        console.error('[CrdtSyncService] Falha no seed via API:', err)
        if (conn.seedAttempts < 3) {
          setTimeout(() => this.seedViaApi(conn), 1500 * conn.seedAttempts)
        }
      })
  }

  /**
   * Create the WebSocket and wire all handlers. Re-invoked on reconnect.
   */
  private connect(key: string, conn: CrdtConnection): void {
    if (conn.disposed) return

    const ws = new WebSocket(conn.wsUrl.toString())
    ws.binaryType = 'arraybuffer'
    conn.ws = ws

    // Receive remote changes from relay. O seed NÃO acontece aqui: é feito
    // de forma atômica no servidor via /crdt/seed (seedViaApi), evitando a
    // race de dois clientes seedando simultaneamente e duplicando o código.
    ws.onmessage = (event) => {
      if (!event.data) return
      try {
        const update = new Uint8Array(event.data as ArrayBuffer)
        Y.applyUpdate(conn.doc, update, 'relay')
      } catch (err) {
        console.error('[CrdtSyncService] Failed to apply update:', err)
      }
    }

    ws.onopen = () => {
      this.reconnectAttempts.set(key, 0)
      // Send full local state so any changes made while disconnected converge.
      // Só envia se há conteúdo local: um doc vazio publicaria um estado
      // vazio que o worker persistiria como 0 chars, sobrescrevendo o seed.
      if (conn.ytext.toString() !== '' && ws.readyState === WebSocket.OPEN) {
        ws.send(Y.encodeStateAsUpdate(conn.doc))
      }
    }

    ws.onerror = (err) => {
      console.error('[CrdtSyncService] WebSocket error:', err)
    }

    ws.onclose = (event) => {
      if (conn.disposed) return

      const attempts = (this.reconnectAttempts.get(key) || 0) + 1
      if (event.code !== 1000 && attempts <= this.maxReconnectAttempts) {
        this.reconnectAttempts.set(key, attempts)
        const delay = this.reconnectDelay * Math.pow(2, attempts - 1)
        console.log(`[CrdtSyncService] Reconnecting ${attempts}/${this.maxReconnectAttempts} in ${delay}ms`)
        setTimeout(() => this.connect(key, conn), delay)
      } else {
        console.warn(`[CrdtSyncService] Max reconnection reached for ${key}`)
        this.reconnectAttempts.delete(key)
        this.connections.delete(key)
      }
    }
  }

  /**
   * Close a single connection and stop reconnecting.
   */
  private dispose(key: string): void {
    const conn = this.connections.get(key)
    if (!conn) return
    conn.disposed = true
    conn.ytext.unobserve(conn.contentHandler)
    conn.ymeta.unobserve(conn.contentHandler)
    conn.doc.off('update', conn.docUpdateHandler)
    this.connections.delete(key)
    this.reconnectAttempts.delete(key)
    if (conn.ws && conn.ws.readyState === WebSocket.OPEN) {
      conn.ws.close()
    }
  }

  /**
   * Publish local changes to CRDT
   */
  publish(
    sessionId: string,
    challengeId: string,
    contentType: string,
    content: string,
    language: string
  ): void {
    const key = `${sessionId}:${challengeId}:${contentType}:${language}`
    const connection = this.connections.get(key)
    if (!connection) return

    const { doc, ytext, ymeta } = connection

    doc.transact(() => {
      const currentContent = ytext.toString()
      if (currentContent !== content) {
        ytext.delete(0, currentContent.length)
        ytext.insert(0, content)
      }
      const currentLanguage = ymeta.get('language')
      if (currentLanguage !== language) {
        ymeta.set('language', language)
      }
    })
  }

  /**
   * Close all connections (cleanup on unmount)
   */
  closeAll(): void {
    this.connections.forEach((conn) => conn.unsubscribe())
    this.connections.clear()
    this.reconnectAttempts.clear()
  }
}

export default new CrdtSyncService()