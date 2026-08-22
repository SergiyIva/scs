-- Журнал обращений моделей к MCP.
--
-- Существует, чтобы отвечать на вопросы, на которые иначе отвечают ощущениями:
-- пользуются ли агенты поиском вообще, каким инструментом, попадают ли в цель
-- с первого запроса, и что именно индекс не находит. Пишется из процесса
-- MCP-сервера, по одной строке на вызов инструмента.
--
-- Здесь намеренно хранится текст запроса: без него «поиск не нашёл» — это
-- строка в счётчике, а не сигнал к доработке. Индекс локальный, наружу ничего
-- не уходит.
--
-- Что с этим делать тому, у кого такие описания хранить нельзя:
--   * `SCS_MCP_LOG=off` — журнал не пишется вовсе;
--   * `scs gc --usage-days N` — чистка, по умолчанию хранится 180 дней.
-- Доступ к записям — это доступ к самой базе индекса: отдельного контура у
-- журнала нет, и права на него ровно те же, что на `chunks`.
CREATE TABLE IF NOT EXISTS mcp_calls (
  id         bigserial   PRIMARY KEY,
  ts         timestamptz NOT NULL DEFAULT now(),
  -- Кто пришёл: MCP отдаёт имя и версию клиента при инициализации.
  -- Именно так различаются Claude Code и Codex, а не по эвристикам.
  client     text,
  client_ver text,
  -- Одна сессия = один процесс MCP-сервера. По ней восстанавливается
  -- последовательность вызовов, а из неё — уточнял ли агент запрос.
  session    uuid        NOT NULL,
  seq        integer     NOT NULL,
  tool       text        NOT NULL,
  repo       text,
  -- Аргументы в нормализованном виде: запрос целиком, остальное как пришло.
  args       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  ms         integer     NOT NULL,
  -- Сколько фрагментов вернули и какова близость лучшего. Ноль результатов —
  -- главный сигнал: это либо дыра в индексе, либо вопрос не к поиску.
  results    integer,
  top_score  real,
  ok         boolean     NOT NULL DEFAULT true,
  error      text
);

CREATE INDEX IF NOT EXISTS mcp_calls_ts_idx ON mcp_calls (ts DESC);
CREATE INDEX IF NOT EXISTS mcp_calls_tool_ts_idx ON mcp_calls (tool, ts DESC);
CREATE INDEX IF NOT EXISTS mcp_calls_session_idx ON mcp_calls (session, seq);
