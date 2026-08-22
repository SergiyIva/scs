#!/usr/bin/env python3
"""Прод-бэкенд эмбеддера на Ryzen AI NPU: тот же контракт §4, цепочка сессий.

Почему цепочка, а не одна сессия. Vitis AI EP собирает из ОДНОЙ сессии одну-две
партиции для NPU, а граф Gemma режется по слоям. Замерено: 24 слоя в одной
сессии дают 23 ошибки `VAIML-COMPILE 1048` и 19 операторов на NPU из 2284;
те же 24 слоя как 24 отдельные сессии компилируются полностью, без единой
ошибки. Переключение NPU между сессиями бесплатно — слой считается за 1.53 мс
и в одиночку, и в цепочке, так что разрез не стоит ничего по скорости.

Таблица токенов (262144x768, 805 МБ) остаётся на CPU намеренно: это выборка
по индексу, а не арифметика, и на NPU ей делать нечего.

В таблицу ВСТРОЕН множитель embed_scale = sqrt(hidden_size). У Gemma3
`embed_tokens` — это ScaledWordEmbedding, она домножает результат внутри себя;
голая таблица даёт вектора меньше в 27.7 раза, и модель об этом не сообщает —
на выходе всё равно единичный вектор правильной формы, просто не тот.
Расхождение ловится только сверкой с эталоном (было 122.8 по максимуму).

Запуск — через run-npu-chain.sh: нужны venv Ryzen AI, окружение XRT
и LimitMEMLOCK=infinity (XRT мапит буферы NPU по 64 МБ с MAP_LOCKED).
"""
from __future__ import annotations

import json
import os
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

PORT = int(os.environ.get("SCS_EMBED_PORT", "8077"))
HOST = "127.0.0.1"
# Бакеты длин: под каждую длину компилируется свой набор сессий, потому что
# NPU не берёт динамические шейпы. Каталоги ищутся рядом с сервисом по маске
# model-chain-<N>; запрос уходит в наименьший подходящий бакет. Один бакет на
# 512 давал 18.1% чанков, упёршихся в контекст, — это уже потеря содержимого,
# а не только точности.
SERVICE_DIR = Path(__file__).resolve().parent
CHAIN_GLOB = os.environ.get("SCS_CHAIN_GLOB", "model-chain-*")
MODEL_ID = os.environ.get("SCS_EMBED_MODEL", "embeddinggemma-300m-npu-chain-fp32head")
PROVIDER = os.environ.get("SCS_NPU_PROVIDER", "VitisAI")
DIMS = 768
# Потолок тела запроса: батч эмбеддингов — это текст, мегабайта хватает
# с запасом, а без потолка один запрос занимает поток на всё время чтения.
MAX_BODY_BYTES = 1 << 20
MAX_INPUTS = int(os.environ.get("SCS_EMBED_MAX_INPUTS", "512"))
# Длина последовательности вкомпилирована в граф: NPU не любит динамические
# шейпы, под каждую длину компилируется свой набор сессий. Всё, что длиннее,
# обрезается и честно помечается truncated.

PREFIX = {
    "query": "task: search result | query: ",
    "document": "title: none | text: ",
}

COLLAPSE_WS = os.environ.get("SCS_EMBED_WS", "collapse") == "collapse"


def model_id(max_tokens: int) -> str:
    """Идентификатор модели входит в content_hash каждого чанка, поэтому в нём
    обязано быть всё, что меняет вектор. Максимальная длина бакета меняет: то,
    что за неё вылезло, обрезается. Без неё индекс, собранный на 512, молча
    переиспользуется после добавления бакета 1024 — вектора остаются с
    обрезанными хвостами, а `--full` рапортует «обрезано 0.0%», потому что
    ничего не считал. Сами бакеты взаимозаменяемы (паддинг закрыт маской,
    косинус между 128/512/1024 — 1.000000), поэтому в имени только максимум.
    """
    return f"{MODEL_ID}-{max_tokens}" + ("+ws" if COLLAPSE_WS else "")


def _provider_options(model_dir: Path, cache_key: str) -> tuple[list, list]:
    if PROVIDER.lower() != "vitisai":
        return ["CPUExecutionProvider"], [{}]
    return (
        ["VitisAIExecutionProvider"],
        [
            {
                "config_file": str(model_dir / "vitisai_config.json"),
                "cache_dir": str(model_dir / "cache"),
                "cache_key": cache_key,
                "enable_cache_file_io_in_mem": 0,
            }
        ],
    )


class Bucket:
    """Цепочка сессий, скомпилированная под одну длину последовательности."""

    def __init__(self, model_dir: Path, seq: int) -> None:
        self.dir = model_dir
        self.seq = seq
        names = sorted(p.stem for p in model_dir.glob("layer_*.onnx"))
        if not names:
            raise SystemExit(f"в {model_dir} нет слоёв layer_*.onnx")
        self.layers = [self._session(n) for n in names]
        # Голова считается на CPU намеренно. Она делает mean-pooling по всем
        # позициям, а в BF16 сумма 500+ слагаемых копит относительную ошибку
        # ~sqrt(n)*2^-8 — ровно то, что видно в замерах: косинус к fp32-эталону
        # 0.9992 на 100 токенах и 0.80 на 1500. Замер с той же цепочкой:
        #   NPU-слои + NPU-голова  → 0.980 к эталону
        #   NPU-слои + CPU-голова  → 0.9994
        # и это стоило 16.7 п.п. recall@5 (70.8% против 87.5%). Голова —
        # норма, пулинг и два Dense, на CPU это единицы миллисекунд, так что
        # выигрыш ради NPU здесь отрицательный.
        self.head = self._session("head", npu=False)
        print(
            f"[embed-npu] бакет {seq}: {len(self.layers)} слоёв + голова, "
            f"провайдер {self.layers[0].get_providers()[0]}",
            flush=True,
        )

    def _session(self, name: str, npu: bool = True) -> ort.InferenceSession:
        so = ort.SessionOptions()
        so.log_severity_level = 3
        # По одному потоку: считает NPU, а лишние потоки ORT только жгут CPU,
        # ради освобождения которого всё и затевалось.
        so.intra_op_num_threads = 1
        so.inter_op_num_threads = 1
        if not npu:
            return ort.InferenceSession(
                str(self.dir / f"{name}.onnx"), so, providers=["CPUExecutionProvider"]
            )
        providers, options = _provider_options(self.dir, name)
        return ort.InferenceSession(
            str(self.dir / f"{name}.onnx"), so, providers=providers, provider_options=options
        )

    def warm(self) -> None:
        """Прогон вхолостую на старте: буфер сессии выделяется при первом
        прогоне, и незачем платить за это первым же настоящим запросом."""
        hidden = np.zeros((1, self.seq, 768), dtype=np.float32)
        mask = np.ones((1, self.seq), dtype=np.int64)
        for layer in self.layers:
            hidden = layer.run(None, {"inputs_embeds": hidden, "attention_mask": mask})[0]
        self.head.run(None, {"hidden": hidden, "attention_mask": mask})

    def run(self, ids: list[int], table: np.ndarray) -> np.ndarray:
        idx = np.zeros(self.seq, dtype=np.int64)
        idx[: len(ids)] = ids
        mask = np.zeros((1, self.seq), dtype=np.int64)
        mask[0, : len(ids)] = 1
        hidden = np.ascontiguousarray(table[idx][None, :, :], dtype=np.float32)
        for layer in self.layers:
            hidden = layer.run(None, {"inputs_embeds": hidden, "attention_mask": mask})[0]
        return self.head.run(None, {"hidden": hidden, "attention_mask": mask})[0][0]


class Chain:
    """Маршрутизатор по бакетам плюс общая таблица токенов и токенизатор."""

    # ОДИН бакет на процесс, и это не осторожность, а измерение.
    #
    # Vitis AI EP не держит в одном процессе несколько скомпилированных моделей
    # разной формы. Сначала это выглядит как падение: прогон меньшей цепочки
    # после большей валит процесс `corrupted size vs. prev_size` или SEGV,
    # причём падает не тот бакет, который виноват. Порядок «создать, прогреть,
    # создать следующий по возрастанию» падение убирает — и этим всё портит,
    # потому что дальше EP отдаёт ЧИСЛА, а числа неверные:
    #
    #   бакет 512 один в процессе          → косинус к fp32-эталону 0.9993
    #   бакеты 128 и 512 вместе, тот же    → 0.0084  (ортогональный мусор)
    #
    # Проверено на всех парах: корректен всегда меньший из загруженных, а
    # больший отдаёт мусор. Ни исключения, ни записи в лог при этом нет.
    # Индекс, собранный так, выглядит здоровым и молча теряет 16.7 п.п.
    # recall@5 — ровно тот «тихий отказ», ради которого написана приёмка.
    #
    # Поэтому: берётся ОДИН каталог — самый длинный из найденных, чтобы ничего
    # не обрезалось. Нужен другой — сузьте SCS_CHAIN_GLOB до него. Несколько
    # бакетов возможны только через отдельный процесс на каждый.
    def __init__(self) -> None:
        found: list[tuple[int, Path]] = []
        for d in SERVICE_DIR.glob(CHAIN_GLOB):
            m = re.fullmatch(r".*?(\d+)", d.name)
            if m and (d / "head.onnx").exists():
                found.append((int(m.group(1)), d))
        if not found:
            raise SystemExit(f"не нашёл ни одного каталога {CHAIN_GLOB} в {SERVICE_DIR}")
        seq, chosen = max(found)
        if len(found) > 1:
            print(f"[embed-npu] бакетов найдено {len(found)}: {sorted(s for s, _ in found)}; "
                  f"беру только {seq} — несколько бакетов в одном процессе "
                  f"молча портят вектора (см. комментарий в коде)", flush=True)
        self.buckets = [Bucket(chosen, seq)]
        self.buckets[0].warm()
        self.max_tokens = seq

        self.model = model_id(self.max_tokens)

        home = self.buckets[0].dir
        # mmap: 805 МБ не нужно держать в куче, ядро само страничит.
        self.table = np.load(home / "embed_table.npy", mmap_mode="r")
        if self.table.shape[1] != DIMS:
            raise SystemExit(f"таблица отдаёт {self.table.shape[1]} измерений, схема ждёт {DIMS}")
        self.tokenizer = Tokenizer.from_file(str(home / "tokenizer.json"))
        self.tokenizer.no_padding()
        self.tokenizer.no_truncation()
        print(f"[embed-npu] бакеты: {[b.seq for b in self.buckets]} | модель {self.model}", flush=True)

    def _prepare(self, text: str) -> str:
        return " ".join(text.split()) if COLLAPSE_WS else text

    def _pick(self, n: int) -> Bucket:
        for b in self.buckets:
            if n <= b.seq:
                return b
        return self.buckets[-1]

    def encode(self, texts: list[str], kind: str) -> tuple[np.ndarray, list[bool]]:
        vectors = np.zeros((len(texts), DIMS), dtype=np.float32)
        truncated: list[bool] = []
        for i, text in enumerate(texts):
            ids = self.tokenizer.encode(self._prepare(PREFIX[kind] + text)).ids
            truncated.append(len(ids) > self.max_tokens)
            ids = ids[: self.max_tokens]
            vectors[i] = self._pick(len(ids)).run(ids, self.table)
        # Голова нормализует, но в BF16 норма уплывает на доли процента.
        # Нормализуем ещё раз: контракт обещает готовые единичные вектора,
        # иначе косинус в БД перестаёт быть скалярным произведением.
        norm = np.linalg.norm(vectors, axis=1, keepdims=True)
        return vectors / np.clip(norm, 1e-12, None), truncated


class Handler(BaseHTTPRequestHandler):
    chain: Chain

    def _send(self, code: int, body: dict) -> None:
        payload = json.dumps(body).encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args) -> None:  # noqa: D102 - тише в journald
        pass

    def do_GET(self) -> None:
        if self.path != "/health":
            self._send(404, {"error": "нет такого маршрута"})
            return
        self._send(
            200,
            {
                "backend": "npu",
                "model": self.chain.model,
                "dims": DIMS,
                "maxTokens": self.chain.max_tokens,
                "ready": True,
            },
        )

    def do_POST(self) -> None:
        if self.path != "/embed":
            self._send(404, {"error": "нет такого маршрута"})
            return
        try:
            # content-length приходит снаружи, поэтому проверяется до read():
            # при -1 read() читает до EOF и клиент бесплатно занимает поток
            # ThreadingHTTPServer, пока держит соединение открытым.
            try:
                length = int(self.headers.get("content-length", "0"))
            except ValueError:
                self._send(400, {"error": "некорректный content-length"})
                return
            if not 0 <= length <= MAX_BODY_BYTES:
                self._send(413, {"error": f"тело больше {MAX_BODY_BYTES} байт"})
                return
            body = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(body, dict):
                self._send(400, {"error": "тело запроса должно быть объектом"})
                return
            inputs = body.get("inputs")
            if not isinstance(inputs, list) or not all(isinstance(s, str) for s in inputs):
                self._send(400, {"error": "inputs должен быть массивом строк"})
                return
            # Мегабайта тела хватает на ~250 тысяч пустых строк, и каждая —
            # законный вход: матрица float32 под ответ заняла бы 732 МБ ещё
            # до tolist() и сериализации. Индексатор шлёт батчами по 64
            # (embed.batchSize), так что потолок в 512 — восьмикратный запас.
            if len(inputs) > MAX_INPUTS:
                self._send(413, {"error": f"больше {MAX_INPUTS} входов за раз"})
                return
            if body.get("dims") not in (None, DIMS):
                self._send(400, {"error": f"эта модель отдаёт {DIMS} измерений"})
                return

            kind = "query" if body.get("kind") == "query" else "document"
            if not inputs:
                self._send(
                    200,
                    {"vectors": [], "model": self.chain.model, "dims": DIMS,
                     "normalized": True, "truncated": []},
                )
                return

            vectors, truncated = self.chain.encode(inputs, kind)
            self._send(
                200,
                {
                    "vectors": vectors.tolist(),
                    "model": self.chain.model,
                    "dims": DIMS,
                    "normalized": True,
                    "truncated": truncated,
                },
            )
        except Exception as err:  # noqa: BLE001 - наружу отдаём как 500 по контракту
            self._send(500, {"error": str(err)})


def main() -> None:
    Handler.chain = Chain()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"embed-npu: http://{HOST}:{PORT} → {Handler.chain.model} ({PROVIDER}, {DIMS}d)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        server.shutdown()


if __name__ == "__main__":
    sys.exit(main())
