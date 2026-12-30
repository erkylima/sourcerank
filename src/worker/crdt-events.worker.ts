/**
 * Worker CRDT: consome updates do Redis pub/sub (canal `sourcerank:crdt`)
 * e persiste o conteúdo no PostgreSQL (session_challenge_content).
 *
 * O yjs-relay publica cada update aplicado; este worker mantém um Y.Doc
 * por chave (sessionId:challengeId:contentType:language), aplica o update,
 * extrai o texto e faz upsert no banco. O polling do backend continua como
 * fallback de resiliência.
 */

import { createClient } from 'redis'
import pg from 'pg'
import * as Y from 'yjs'

const REDIS_URL = process.env.REDIS_URL || 'redis://redis:6379'
const DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgresql://sourcerank:sourcerank_dev@postgres:5432/sourcerank'
const CHANNEL = 'sourcerank:crdt'

interface CrdtUpdateEvent {
  type: string
  sessionId: string
  challengeId: string | number
  contentType: string
  language: string
  update: string // base64
}

const pool = new pg.Pool({ connectionString: DATABASE_URL })
const redis = createClient({ url: REDIS_URL })

redis.on('error', (err) => console.error('[CrdtWorker] Redis error:', err.message))

async function persistContent(
  sessionId: string,
  challengeId: number,
  contentType: string,
  language: string,
  content: string
): Promise<void> {
  await pool.query(
    `INSERT INTO session_challenge_content
       (session_id, challenge_id, content_type, language, content, started)
     VALUES ($1, $2, $3, $4, $5, true)
     ON CONFLICT (session_id, challenge_id, content_type)
     DO UPDATE SET
       content = EXCLUDED.content,
       language = EXCLUDED.language,
       started = true,
       updated_at = NOW()`,
    [sessionId, challengeId, contentType, language, content]
  )
}

async function handleEvent(raw: string): Promise<void> {
  let event: CrdtUpdateEvent
  try {
    event = JSON.parse(raw)
  } catch {
    console.error('[CrdtWorker] Evento inválido (JSON):', raw.slice(0, 120))
    return
  }

  if (event.type !== 'update' || !event.update || !event.sessionId) {
    return
  }

  const challengeId = Number(event.challengeId)
  if (!Number.isInteger(challengeId) || challengeId <= 0) {
    console.error('[CrdtWorker] challengeId inválido:', event.challengeId)
    return
  }

  const key = `${event.sessionId}:${challengeId}:${event.contentType}:${event.language}`
  // O relay publica o estado COMPLETO (autoritativo). Substituir o doc a cada
  // evento evita acumular clocks distintos e duplicar conteúdo ao mesclar
  // estados de clientes diferentes.
  const doc = new Y.Doc()

  try {
    Y.applyUpdate(doc, Uint8Array.from(Buffer.from(event.update, 'base64')))
  } catch (err) {
    console.error('[CrdtWorker] Falha ao aplicar update:', (err as Error).message)
    return
  }

  const content = doc.getText('content').toString()
  const language = (doc.getMap('meta').get('language') as string) || event.language

  try {
    await persistContent(event.sessionId, challengeId, event.contentType, language, content)
    console.log(`[CrdtWorker] 💾 Persistido ${key} (${content.length} chars)`)
  } catch (err) {
    console.error('[CrdtWorker] Falha ao persistir:', (err as Error).message)
  }
}

async function main(): Promise<void> {
  await redis.connect()
  // node-redis v4: o listener deve ser passado ao subscribe; sem ele, o
  // listener registrado é `undefined` e o client crasha no primeiro message.
  await redis.subscribe(CHANNEL, (message: string) => {
    void handleEvent(message)
  })
  console.log(`[CrdtWorker] ✅ Assinando ${CHANNEL} — persistência event-driven ativa`)

  const shutdown = async () => {
    console.log('[CrdtWorker] Encerrando...')
    await redis.quit().catch(() => {})
    await pool.end().catch(() => {})
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((err) => {
  console.error('[CrdtWorker] ❌ Erro fatal:', err.message)
  process.exit(1)
})