import Redis from 'ioredis'
import config from './env'

let client: Redis | null = null

/**
 * Cliente Redis lazy para idempotência (SETNX/TTL).
 * Sem pub/sub — apenas SET/GET/SETNX/DEL. Se o Redis estiver indisponível,
 * os chamadores devem degradaçar para o fluxo normal (dedupe é best-effort).
 */
export function getRedis(): Redis {
  if (!client) {
    client = new Redis(config.redis.url, { maxRetriesPerRequest: 2 })
    client.on('error', (err) => console.error('[redis] erro:', err.message))
    client.connect().catch((err) => console.error('[redis] connect falhou:', err.message))
  }
  return client
}

export default getRedis