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
let counter = 0

/**
 * Номер и время берутся в НАЧАЛЕ вызова, а не в конце.
 *
 * Иначе при перекрывающихся вызовах порядок в журнале — это порядок
 * завершения, и оконные функции отчёта (`ORDER BY seq`) считают уточнением
 * то, что уточнением не было: быстрый второй поиск «обгонит» медленный
 * первый. Логирование при этом молчит, а метрика эффективности врёт.
 */
export function begin(): { seq: number; startedAt: Date } {
  counter += 1
  return { seq: counter, startedAt: new Date() }
}

export interface CallOutcome {
  repo?: string
  results?: number
  topScore?: number
}

export interface Client {
  name?: string
  version?: string
}

/**
 * Журнал можно выключить: `SCS_MCP_LOG=off`.
 *
 * Он хранит текст запросов — в них описывают внутреннюю логику своими словами.
 * Для локального индекса это ровно то, ради чего журнал и заведён, но если
 * сервер поднимают там, где такие описания хранить нельзя, выключатель должен
 * быть, и он должен быть один и явный.
 */
const ENABLED = (process.env.SCS_MCP_LOG ?? 'on') !== 'off'

export function record(
  tool: string,
  args: Record<string, unknown>,
  client: Client,
  started: { seq: number; startedAt: Date },
  ms: number,
  outcome: CallOutcome,
  error?: unknown,
): void {
  if (!ENABLED) return
  // Всё, включая подготовку значений и получение пула, — внутри try.
  // db() читает и валидирует конфиг и может бросить синхронно; без этого
  // обёртки исключение журнала вылетало бы вместо готового ответа
  // инструмента, а в ветке ошибки — подменяло бы исходную.
  try {
    insert(tool, args, client, started, ms, outcome, error)
  } catch (err) {
    warn(err)
  }
}

function insert(
  tool: string,
  args: Record<string, unknown>,
  client: Client,
  started: { seq: number; startedAt: Date },
  ms: number,
  outcome: CallOutcome,
  error?: unknown,
): void {
  const sql = `INSERT INTO mcp_calls
      (session, seq, ts, client, client_ver, tool, repo, args, ms, results, top_score, ok, error)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`
  const values = [
    session,
    started.seq,
    started.startedAt,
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
  db().query(sql, values).catch(warn)
}

let warned = false

/** Один раз на процесс: иначе сломанная база превратит stderr в поток. */
function warn(err: unknown): void {
  if (warned) return
  warned = true
  console.error('[scs-mcp] журнал использования недоступен:', err instanceof Error ? err.message : err)
}
