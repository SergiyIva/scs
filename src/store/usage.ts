import { db } from './pool.js'

/**
 * Отчёт по журналу MCP: не «сколько вызовов», а «помогает ли инструмент».
 *
 * Три метрики, которые отвечают на вопрос доработки продукта:
 *
 *  — доля пустых выдач: поиск позвали, а он ничего не нашёл. Это либо дыра
 *    в индексе (репозиторий не подключён, файл не той длины), либо вопрос,
 *    на который поиск отвечать не должен;
 *  — медианная близость лучшего результата: выдача непустая, но насколько она
 *    по делу. Косинус ниже ~0.35 на практике означает «нашлось что попало»;
 *  — доля уточнений: сколько раз агент звал search_code повторно в той же
 *    сессии в течение двух минут. Уточнение — нормальная работа, но его рост
 *    означает, что с первого запроса не попадаем.
 *
 * Плюс follow-through: expand_context или find_similar_code сразу после
 * search_code означают, что агент пошёл по выдаче, а не отбросил её.
 */

export interface ToolStat {
  tool: string
  calls: number
  clients: string
  p50ms: number
  p95ms: number
  empty: number
  medianTop: number | null
  errors: number
}

export interface UsageReport {
  since: Date
  total: number
  byTool: ToolStat[]
  byClient: { client: string; calls: number; sessions: number }[]
  byDay: { day: string; calls: number }[]
  refineRate: number | null
  followThroughRate: number | null
  worstQueries: { query: string; repo: string | null; results: number; ts: Date }[]
}

export async function usageReport(days: number): Promise<UsageReport> {
  const since = `now() - ($1 || ' days')::interval`
  // Строки приводятся к своим формам вручную: типы pg требуют индексную
  // сигнатуру, а описывать её на каждый агрегат — шум ради шума.
  const q = async <T>(sql: string, params: unknown[] = [String(days)]): Promise<T[]> =>
    (await db().query(sql, params)).rows as T[]

  const [totalRow] = await q<{ n: string; since: Date }>(
    `SELECT count(*)::text AS n, min(ts) AS since FROM mcp_calls WHERE ts > ${since}`,
  )

  const byTool = await q<ToolStat & { calls: string; empty: string; errors: string }>(
    `SELECT tool,
            count(*)::text                                                    AS calls,
            string_agg(DISTINCT coalesce(client, '?'), ', ')                  AS clients,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY ms)::int              AS "p50ms",
            percentile_cont(0.95) WITHIN GROUP (ORDER BY ms)::int             AS "p95ms",
            count(*) FILTER (WHERE results = 0)::text                         AS empty,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY top_score)
              FILTER (WHERE top_score IS NOT NULL)                            AS "medianTop",
            count(*) FILTER (WHERE NOT ok)::text                              AS errors
       FROM mcp_calls WHERE ts > ${since}
      GROUP BY tool ORDER BY count(*) DESC`,
  )

  const byClient = await q<{ client: string; calls: string; sessions: string }>(
    `SELECT coalesce(client, '?') AS client, count(*)::text AS calls,
            count(DISTINCT session)::text AS sessions
       FROM mcp_calls WHERE ts > ${since}
      GROUP BY 1 ORDER BY count(*) DESC`,
  )

  const byDay = await q<{ day: string; calls: string }>(
    `SELECT to_char(date_trunc('day', ts), 'YYYY-MM-DD') AS day, count(*)::text AS calls
       FROM mcp_calls WHERE ts > ${since}
      GROUP BY 1 ORDER BY 1`,
  )

  // Уточнение: следующий вызов в той же сессии — снова поиск, в пределах двух
  // минут, и запрос ДРУГОЙ. Дословный повтор — это ретрай клиента после сбоя
  // или таймаута, и считать его уточнением значит завышать метрику ровно там,
  // где она должна была бы забить тревогу.
  const [refine] = await q<{ rate: number | null }>(
    `WITH pairs AS (
       SELECT tool,
              args->>'query'                   AS query,
              lead(tool)             OVER w    AS next_tool,
              lead(args->>'query')   OVER w    AS next_query,
              lead(ts)               OVER w - ts AS gap
         FROM mcp_calls WHERE ts > ${since}
        WINDOW w AS (PARTITION BY session ORDER BY seq)
     )
     SELECT avg((next_tool = 'search_code'
                 AND gap < interval '2 minutes'
                 AND next_query IS DISTINCT FROM query)::int)::float8 AS rate
       FROM pairs WHERE tool = 'search_code'`,
  )

  const [follow] = await q<{ rate: number | null }>(
    `WITH pairs AS (
       SELECT tool, results,
              lead(tool) OVER w AS next_tool,
              lead(ts)   OVER w - ts AS gap
         FROM mcp_calls WHERE ts > ${since}
        WINDOW w AS (PARTITION BY session ORDER BY seq)
     )
     SELECT avg((next_tool IN ('expand_context', 'find_similar_code')
                 AND gap < interval '2 minutes')::int)::float8 AS rate
       FROM pairs WHERE tool = 'search_code' AND coalesce(results, 0) > 0`,
  )

  // То, ради чего журнал и заводился: конкретные запросы, на которые индекс
  // не ответил. Счётчик пустых выдач говорит «есть проблема», этот список —
  // «вот какая».
  const worstQueries = await q<{ query: string; repo: string | null; results: number; ts: Date }>(
    `SELECT args->>'query' AS query, repo, coalesce(results, 0) AS results, ts
       FROM mcp_calls
      WHERE ts > ${since} AND tool = 'search_code'
        AND args ? 'query' AND coalesce(results, 0) = 0
      ORDER BY ts DESC LIMIT 20`,
  )

  return {
    since: totalRow?.since ?? new Date(),
    total: Number(totalRow?.n ?? 0),
    byTool: byTool.map((t) => ({
      ...t,
      calls: Number(t.calls),
      empty: Number(t.empty),
      errors: Number(t.errors),
      medianTop: t.medianTop === null ? null : Number(t.medianTop),
    })),
    byClient: byClient.map((c) => ({ ...c, calls: Number(c.calls), sessions: Number(c.sessions) })),
    byDay: byDay.map((d) => ({ ...d, calls: Number(d.calls) })),
    refineRate: refine?.rate ?? null,
    followThroughRate: follow?.rate ?? null,
    worstQueries,
  }
}


/**
 * Срок хранения журнала.
 *
 * Журнал хранит текст запросов и растёт бесконечно, а ценность у старых
 * записей падает быстро: доработку планируют по последним неделям, а не по
 * прошлогодним. Поэтому чистка — часть `scs gc`, а не отдельный ритуал,
 * который забудут выполнить.
 */
export async function pruneUsage(days: number): Promise<number> {
  const { rowCount } = await db().query(
    `DELETE FROM mcp_calls WHERE ts < now() - ($1 || ' days')::interval`,
    [String(days)],
  )
  return rowCount ?? 0
}
