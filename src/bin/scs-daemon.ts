#!/usr/bin/env node
import { loadConfig, VECTOR_DIMS } from '../config.js'
import { Embedder } from '../embed/client.js'
import { watchRepo, type RepoWatcher } from '../indexer/watch.js'
import { closeDb } from '../store/pool.js'

/**
 * Демон инкрементальной индексации.
 *
 * Существует ради одного свойства: индекс не должен молча устаревать. Устаревший
 * индекс хуже отсутствующего — агент получает уверенный ответ про код, которого
 * уже нет, и не имеет способа это заметить.
 *
 * Запускается user-level systemd-юнитом (packaging/scs-daemon.service).
 * Пишет в stdout, логи собирает journald.
 */

function stamp(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19)
}

/**
 * Ждёт эмбеддер перед стартом слежения.
 *
 * Без этого демон умирал от чужого перезапуска: `watchRepo` первым делом
 * спрашивает у эмбеддера идентификатор модели, и пока тот поднимается (а на
 * NPU это десятки секунд), все репозитории падают с «fetch failed». Дальше
 * systemd делал пять попыток по пять секунд и сдавался насовсем — индекс
 * тихо переставал обновляться, причём в момент, когда чинили что-то другое.
 */
async function waitForEmbedder(url: string, log: (m: string) => void): Promise<'ok' | 'timeout' | 'mismatch'> {
  const deadline = Date.now() + 10 * 60_000
  // Готовность определяется тем же кодом, что и рабочий путь: Embedder.health()
  // требует корректный JSON с backend, model и dims. Проверка одного лишь
  // статуса 200 пропустила бы полуподнятый сервис, и watchRepo упал бы уже на
  // получении модели — то есть ожидание отработало бы вхолостую.
  const embedder = new Embedder()
  let announced = false
  while (Date.now() < deadline) {
    const health = await embedder.health()
    if (health) {
      // Размерность сверяется здесь же. health() принимает любое число, а
      // model() чужую размерность отвергает — то есть готовность прошла бы,
      // а первый же watchRepo упал. И ждать в этом случае нечего: несовпадение
      // размерности это не «сервис ещё поднимается», а другая модель за тем же
      // адресом, само оно не исправится.
      if (health.dims !== VECTOR_DIMS) {
        console.error(
          `Эмбеддер ${url} отдаёт ${health.dims} измерений, а схема БД рассчитана на ${VECTOR_DIMS}. ` +
            'Это другая модель, а не незапустившийся сервис — ожидание не поможет.',
        )
        return 'mismatch'
      }
      if (announced) log('эмбеддер поднялся, продолжаю')
      return 'ok'
    }
    if (!announced) {
      announced = true
      log(`эмбеддер ${url} недоступен, жду его до 10 минут`)
    }
    await new Promise((r) => setTimeout(r, 5_000))
  }
  return 'timeout'
}

async function main(): Promise<void> {
  const cfg = loadConfig()
  const repos = cfg.repos.filter((r) => r.watch)

  if (!repos.length) {
    console.error('Нет репозиториев с watch: true — демону нечего делать.')
    process.exitCode = 1
    return
  }

  const watchers: RepoWatcher[] = []
  const log = (msg: string) => console.log(`${stamp()}  ${msg}`)

  // Не молчим и не делаем вид, что можем работать: watchRepo первым делом
  // спросит модель у эмбеддера и упадёт. Причину различаем — при тайм-ауте
  // перезапуск даст ещё десять минут ожидания и рано или поздно поможет,
  // при несовпадении размерности не поможет никогда.
  const ready = await waitForEmbedder(cfg.embed.url, log)
  if (ready === 'timeout') {
    console.error(`Эмбеддер ${cfg.embed.url} не поднялся за 10 минут — выхожу, systemd перезапустит.`)
  }
  if (ready !== 'ok') {
    process.exitCode = 1
    return
  }


  for (const repo of repos) {
    try {
      watchers.push(await watchRepo(repo, { onEvent: log }))
    } catch (err) {
      // Один недоступный репозиторий не должен ронять слежение за остальными.
      log(`${repo.name}: не удалось начать слежение — ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (!watchers.length) {
    console.error('Ни за одним репозиторием следить не удалось.')
    process.exitCode = 1
    return
  }

  const shutdown = async (signal: string) => {
    log(`получен ${signal}, останавливаюсь`)
    await Promise.allSettled(watchers.map((w) => w.stop()))
    await closeDb()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))

  log(`демон запущен, репозиториев под слежением: ${watchers.length}`)
}

void main()
