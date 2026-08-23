"""Компиляция цепочки под NPU: 24 слоя + голова, по сессии на каждый.

Одноразовая операция на бакет — дальше сессии поднимаются из cache/ за секунды.
Делайте её при остановленном сервисе: пик памяти компилятора 7.4 ГБ, а делить
NPU с обслуживанием запросов незачем.

    python compile_chain.py model-chain-1024
"""
import os, sys, time, onnxruntime as ort
from pathlib import Path
d = Path(sys.argv[1])
names = sorted(p.stem for p in d.glob("layer_*.onnx")) + ["head"]
for i, n in enumerate(names, 1):
    so = ort.SessionOptions(); so.log_severity_level = 3
    so.intra_op_num_threads = 1; so.inter_op_num_threads = 1
    t = time.perf_counter()
    ort.InferenceSession(str(d / f"{n}.onnx"), so, providers=["VitisAIExecutionProvider"],
        provider_options=[{"config_file": str(d/"vitisai_config.json"), "cache_dir": str(d/"cache"),
                           "cache_key": n, "enable_cache_file_io_in_mem": 0}])
    print(f"[{i}/{len(names)}] {n}: {time.perf_counter()-t:.1f} с", flush=True)
print("готово", flush=True)
