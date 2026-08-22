import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadConfig, findRepo } from '../config.js'
import { search, findSimilar, type SearchMode } from '../store/search.js'
import { status } from '../store/schema.js'
import { db } from '../store/pool.js'
import { formatHits } from './format.js'
import { renderRepoMap, type DirRow } from './repomap.js'
import { begin, record, type CallOutcome } from './usage.js'

/**
 * MCP-сервер поверх индекса. Транспорт — stdio, поэтому сетевого surface нет вовсе.
 *
 * Один search_code недостаточно: модель регулярно нуждается в уточнении контекста
 * и в понимании структуры незнакомого проекта. Поэтому пять инструментов,
 * и у каждого в описании явно сказано, КОГДА ИМ НЕ ПОЛЬЗОВАТЬСЯ — без этого
 * модель начинает звать семантический поиск там, где точнее grep или LSP.
 */

const cfg = loadConfig()
const defaultRepo = process.env.SCS_REPO ?? cfg.repos[0]?.name ?? ''

function text(s: string) {
  return { content: [{ type: 'text' as const, text: s }] }
}

/**
 * Обёртка, которая пишет вызов в журнал использования.
 *
 * Инструменты оборачиваются все, а не только поиск: половина вопроса «как
 * агенты пользуются MCP» — это соотношение между ними. Например, expand_context
 * сразу после search_code означает, что выдача пригодилась, а повторный
 * search_code с другим запросом — что нет.
 *
 * Обработчику передаётся `out`, куда он кладёт то, что знает только он:
 * сколько нашлось и какова близость лучшего. Ошибка журнала не должна ронять
 * инструмент, поэтому record гасит свои исключения сам.
 */
function tracked<A extends Record<string, unknown>, R>(
  server: McpServer,
  tool: string,
  fn: (args: A, out: CallOutcome) => Promise<R>,
): (args: A) => Promise<R> {
  return async (args: A) => {
    // Номер и время — до await: при перекрывающихся вызовах иначе получится
    // порядок завершения, а отчёт по нему считает уточнения и follow-through.
    const started = begin()
    const t0 = performance.now()
    const out: CallOutcome = {}
    const client = server.server.getClientVersion() ?? {}
    try {
      const result = await fn(args, out)
      record(tool, args, client, started, performance.now() - t0, out)
      return result
    } catch (err) {
      record(tool, args, client, started, performance.now() - t0, out, err)
      throw err
    }
  }
}

export function buildServer(): McpServer {
  const server = new McpServer({ name: 'scs', version: '0.1.0' })

  server.registerTool(
    'search_code',
    {
      title: 'Семантический поиск по коду',
      description:
        'Найти код по СМЫСЛУ описания, а не по точному имени. Используйте, когда не знаете, ' +
        'как называется искомая функция или файл: «где обрабатывается повторная отправка ' +
        'платежа», «как реализована инвалидация кеша», «что происходит при истечении сессии». ' +
        'Возвращает несколько точных фрагментов с путями и номерами строк вместо чтения файлов ' +
        'целиком. Если имя символа вам ИЗВЕСТНО — используйте Grep, он быстрее и точнее. ' +
        'Он же нужен, когда требуется ПОЛНОТА: здесь возвращаются k лучших по смыслу, ' +
        'а не все совпадения, — «найти все места, где …» этим инструментом не решается. ' +
        'Для вопросов «кто вызывает эту функцию» и «где она определена» используйте LSP. ' +
        'В индексе не только код: Markdown и MDX режутся по заголовкам и попадают в ту же ' +
        'выдачу. Иногда документ отвечает на вопрос лучше кода, но место в k он занимает ' +
        'наравне с ним — если нужен только код, отфильтруйте через lang. ' +
        'Запрос можно писать на любом языке: модель многоязычная, и русский запрос ' +
        'к англоязычному коду работает не хуже английского.',
      inputSchema: {
        query: z.string().describe('Описание искомой логики на естественном языке'),
        k: z.number().int().min(1).max(30).optional().describe('Сколько результатов (по умолчанию 8)'),
        repo: z.string().optional().describe('Имя репозитория, если их несколько'),
        path_glob: z
          .string()
          .optional()
          .describe('Ограничить путём, синтаксис SQL LIKE, например packages/queue/%'),
        // markdown и mdx перечислены не для полноты списка: документация лежит
        // в том же индексе и конкурирует за место в выдаче, а отфильтровать её
        // (или, наоборот, искать только по ней) можно было лишь угадав значение —
        // в описании его не было.
        lang: z
          .string()
          .optional()
          .describe('typescript | tsx | javascript | jsx | markdown | mdx'),
        mode: z
          .enum(['hybrid', 'semantic', 'lexical'])
          .optional()
          .describe(
            'semantic по умолчанию (замерено как лучший). hybrid лишь ДОБАВЛЯЕТ лексическую ' +
              'ветку в слияние и точного совпадения не гарантирует; если нужна конкретная ' +
              'строка или сообщение об ошибке дословно — Grep или mode=lexical.',
          ),
        include_history: z
          .boolean()
          .optional()
          .describe(
            'Разрешить в выдаче удалённые файлы из истории git. Нужно для вопросов «а как это ' +
              'было до рефакторинга»; в обычном поиске только мешает, поэтому выключено. ' +
              'Именно разрешить, а не потребовать: живой код продолжает конкурировать ' +
              'и обычно выигрывает — чтобы получить только прошлое, добавьте в запрос, ' +
              'что ищете удалённую или прежнюю версию.',
          ),
      },
    },
    tracked(server, 'search_code', async ({ query, k, repo, path_glob, lang, mode, include_history }, out) => {
      out.repo = repo ?? defaultRepo
      const hits = await search({
        repo: repo ?? defaultRepo,
        query,
        k: k ?? cfg.search.topK,
        mode: mode as SearchMode | undefined,
        pathGlob: path_glob,
        lang,
        includeDeleted: include_history,
      })
      out.results = hits.length
      out.topScore = hits[0]?.sim ?? undefined
      return text(formatHits(hits, cfg.search.tokenBudget))
    }),
  )

  server.registerTool(
    'find_similar_code',
    {
      title: 'Смысловые дубли фрагмента',
      description:
        'Найти места, где делается ТО ЖЕ САМОЕ, что во фрагменте по указанной позиции — ' +
        'даже если они названы совершенно иначе и лежат в других пакетах. Используйте перед ' +
        'рефакторингом («где ещё в проекте такая же логика ретраев»), при поиске дублей и ' +
        'при переносе правки во все копии. Grep такое не находит принципиально, потому что ' +
        'дубли отличаются именами.',
      inputSchema: {
        path: z.string().describe('Путь к файлу относительно корня репозитория'),
        line: z.number().int().min(1).describe('Любая строка внутри интересующего фрагмента'),
        k: z.number().int().min(1).max(30).optional(),
        repo: z.string().optional(),
        exclude_same_file: z
          .boolean()
          .optional()
          .describe('Исключить сам файл, по умолчанию true. Прошлые версии файла из истории git это не убирает — для них include_history.'),
        include_history: z
          .boolean()
          .optional()
          .describe(
            'Искать дубли и среди удалённых файлов из истории git. По умолчанию нет: ' +
              'у переписанного файла ближайший сосед — его собственный предок, и выдача ' +
              'вырождается в историю вместо дублей.',
          ),
      },
    },
    tracked(server, 'find_similar_code', async ({ path, line, k, repo, exclude_same_file, include_history }, out) => {
      out.repo = repo ?? defaultRepo
      const hits = await findSimilar(
        repo ?? defaultRepo,
        path,
        line,
        k ?? cfg.search.topK,
        exclude_same_file ?? true,
        include_history ?? cfg.search.includeDeleted,
      )
      out.results = hits.length
      out.topScore = hits[0]?.sim ?? undefined
      return text(formatHits(hits, cfg.search.tokenBudget))
    }),
  )

  server.registerTool(
    'expand_context',
    {
      title: 'Показать окрестности фрагмента',
      description:
        'Показать конкретный диапазон строк файла с окружением. Существует ровно затем, чтобы ' +
        'не читать файл целиком ради двадцати строк после того, как search_code уже указал ' +
        'нужное место. Если нужен файл целиком — используйте Read.',
      inputSchema: {
        path: z.string(),
        start_line: z.number().int().min(1),
        end_line: z.number().int().min(1),
        before: z.number().int().min(0).max(200).optional().describe('Строк до (по умолчанию 20)'),
        after: z.number().int().min(0).max(200).optional().describe('Строк после (по умолчанию 20)'),
        repo: z.string().optional(),
      },
    },
    tracked(server, 'expand_context', async ({ path, start_line, end_line, before, after, repo }, out) => {
      out.repo = repo ?? defaultRepo
      const r = findRepo(cfg, repo ?? defaultRepo)
      const src = await readFile(join(r.path, path), 'utf8')
      const lines = src.split('\n')

      const from = Math.max(1, start_line - (before ?? 20))
      const to = Math.min(lines.length, end_line + (after ?? 20))
      const width = String(to).length

      const body = lines
        .slice(from - 1, to)
        .map((l, i) => {
          const n = from + i
          const marker = n >= start_line && n <= end_line ? '>' : ' '
          return `${marker} ${String(n).padStart(width)}  ${l}`
        })
        .join('\n')

      out.results = to - from + 1
      return text(`${path}:${from}-${to}  (искомое помечено «>»)\n${body}`)
    }),
  )

  server.registerTool(
    'repo_map',
    {
      title: 'Структура репозитория и экспорты',
      description:
        'Обзор каталогов с количеством файлов и списком экспортируемых символов. Используйте ' +
        'для ориентации в незнакомом проекте ПЕРЕД тем, как искать конкретику: понять, какие ' +
        'вообще есть пакеты и за что каждый отвечает. Выдача ограничена бюджетом: если каталогов ' +
        'много, сузьте область через path_prefix.',
      inputSchema: {
        repo: z.string().optional(),
        path_prefix: z.string().optional().describe('Ограничить поддеревом, например packages/'),
        depth: z.number().int().min(1).max(5).optional().describe('Глубина группировки, по умолчанию 2'),
        max_tokens: z
          .number()
          .int()
          .min(200)
          .max(20000)
          .optional()
          .describe('Бюджет ответа в токенах, по умолчанию 4000'),
      },
    },
    tracked(server, 'repo_map', async ({ repo, path_prefix, depth, max_tokens }, out) => {
      out.repo = repo ?? defaultRepo
      const d = depth ?? 2
      const { rows } = await db().query<DirRow>(
        `SELECT array_to_string((string_to_array(l.path, '/'))[1:$3], '/') AS dir,
                count(DISTINCT l.path)::int                                AS files,
                -- Для кода это экспорты, для документации — заголовки документов
                -- (карточка md несёт title в symbol). Оба отвечают на один вопрос:
                -- «что тут вообще есть».
                (array_agg(DISTINCT l.symbol)
                   FILTER (WHERE l.symbol IS NOT NULL
                             AND (l.exported OR l.kind = 'file_card')))[1:40] AS symbols
           FROM chunk_locations l
           JOIN repos r ON r.id = l.repo_id
          WHERE r.name = $1
            AND ($2::text IS NULL OR l.path LIKE $2 || '%')
          GROUP BY dir
          ORDER BY dir`,
        [repo ?? defaultRepo, path_prefix ?? null, d],
      )

      const normalized = rows.map((r) => ({ ...r, symbols: r.symbols ?? [] }))
      out.results = normalized.length
      return text(renderRepoMap(normalized, max_tokens ?? cfg.search.tokenBudget))
    }),
  )

  server.registerTool(
    'index_status',
    {
      title: 'Состояние индекса',
      description:
        'Сколько файлов и чанков проиндексировано и когда. Нужен, чтобы отличить «такого кода ' +
        'в проекте нет» от «индекс устарел и не видит недавние изменения». Проверяйте, если ' +
        'search_code не нашёл того, что вы точно ожидали увидеть. «Последняя правка в индексе» — ' +
        'граница свежести: изменения после этого момента поиск ещё не видит.',
      inputSchema: {},
    },
    tracked(server, 'index_status', async (_args, out) => {
      const s = await status()
      out.results = s.repos.length
      const when = (d: Date | null) => d?.toISOString().replace('T', ' ').slice(0, 19) ?? 'никогда'
      const lines = s.repos.map(
        (r) =>
          `${r.name}: файлов ${r.files}, чанков ${r.chunks}` +
          `${r.history ? `, из истории git ещё ${r.history}` : ''}` +
          // Отвечаем на вопрос, который задают статусу на самом деле: попала ли
          // в индекс правка, сделанная только что. Полный проход этого не говорит.
          `; последняя правка в индексе ${when(r.lastChange)}` +
          `, полный проход ${when(r.lastIndexed)}`,
      )
      return text(
        [
          `модель: ${cfg.embed.model} (${cfg.embed.backend})`,
          // Реранкер меняет и качество, и время ответа втрое-тридцатикратно,
          // поэтому его состояние стоит рядом с моделью, а не в отдельном месте.
          `реранкер: ${cfg.search.rerank.enabled ? `включён, ${cfg.search.rerank.url}` : 'выключен'}`,
          `уникальных векторов: ${s.totalChunks}`,
          ...lines,
        ].join('\n'),
      )
    }),
  )

  return server
}

export async function runStdio(): Promise<void> {
  const server = buildServer()
  await server.connect(new StdioServerTransport())
}
