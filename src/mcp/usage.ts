import { randomUUID } from 'node:crypto'
import { db } from '../store/pool.js'

/**
 * Журнал обращений к MCP: кто, чем и с каким успехом пользовался.
 *
 * Смысл не в счётчиках, а в двух вопросах, на которые иначе отвечают на глаз:
 * зовут ли агенты поиск там, где он нужен, и находит ли он. Поэтому вместе с
 * фактом вызова пишется результат — сколько фрагментов вернули и какова
 * близость лучшего. Ноль результатов и низкий top_score — это заявка на
 * доработку индекса, а не строка в статистике.
 *
 * Запись не должна мешать работе инструмента: она идёт в фоне и любые её
 * ошибки гасятся. Поиск, упавший из-за журнала, — худший из возможных исходов.
 */

/** Одна сессия = один процесс MCP-сервера: по ней видно последовательность вызовов. */
const session = randomUUID()
let seq = 0

export interface CallOutcome {
  repo?: string
  results?: number
  topScore?: number
}

export interface Client {
  name?: string
  version?: string
}

export function record(
  tool: string,
  args: Record<string, unknown>,
  client: Client,
  ms: number,
  outcome: CallOutcome,
  error?: unknown,
): void {
  seq += 1
  const sql = `INSERT INTO mcp_calls
      (session, seq, client, client_ver, tool, repo, args, ms, results, top_score, ok, error)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`
  const values = [
    session,
    seq,
    client.name ?? null,
    client.version ?? null,
    tool,
    outcome.repo ?? null,
    JSON.stringify(args ?? {}),
    Math.round(ms),
    outcome.results ?? null,
    outcome.topScore ?? null,
    !error,
    error ? String(error instanceof Error ? error.message : error).slice(0, 500) : null,
  ]
  // Намеренно без await: инструмент уже посчитал ответ, и ждать вставку незачем.
  db()
    .query(sql, values)
    .catch((err) => {
      // Один раз на процесс: иначе сломанная база превратит stderr в поток.
      if (!warned) {
        warned = true
        console.error('[scs-mcp] журнал использования недоступен:', err.message)
      }
    })
}

let warned = false
