Plano Final Aprovado ✅

Resumo Executivo

A análise completa descobriu que o SourceRank usa polling pesado a cada 5 segundos, verificando ~35.000 combinações (sessões × desafios × linguagens). O projeto decidiu usar Redis container via Docker Compose para event-driven CRDT sincronização.

---
Próximos Passos Recomendados:

Passo 1 — Verificar Configurações Existentes

- Confirmar se docker-compose.yml já tem network 'sourcerank' e volumes pré-existentes antes de adicionar o serviço Redis
- Localizar yjs-relay/server.js (confirmado em /yjs-relay/)

Passo 2 — Implementação do Worker CRDT Completo com Fallback Opcional

Arquivo novo: worker/crdt-events.worker.ts ou similar no diretório /src/worker/

O worker irá:
1. Consumir eventos de broadcast via Redis (sourcerank:broadcast)
2. Persistir conteúdo do snapshot diretamente na tabela PostgreSQL (substituindo polling)
3. Manter o backend polling como fallback se Redis falhar ou para resiliência adicional

Passo 3 — Adicionar Eventos ao Relay Yjs

Arquivo: yjs-relay/server.js (+~25 linhas)
- Importar cliente Redis (redis/redis-stack:latest)
- Publicar eventos em canais por sessão/challenge/linguagem após cada WebSocket update

Passo 4 — Docker Compose e Configuração

Adicionar serviço redis ao docker-compose.yml:
services:
  redis:
    image: redis/redis-stack:latest
    container_name: sourcerank-redis
    ports: ["6379:6379"]
    volumes: [redis_data:/data]
    networks: [sourcerank]

volumes: { yjs_snapshots, postgres_data, redis_data }

---
Perguntas Clarificadoras Respondidas ✅

1. Provider de Redis: Container local Docker (decisão confirmada)
2. Escopo da implementação: Worker CRDT completo com fallback opcional para resiliência adicional