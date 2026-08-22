"""Разрезаем EmbeddingGemma на цепочку: 24 однослойные модели + голова.

Почему по одному слою: VAIML собирает одну-две партиции на сессию, а Gemma
режется по слоям, поэтому в одной сессии из 24 слоёв компилируется только один
кусок, остальные падают с VAIML-COMPILE 1048. Замер показал, что переключение
NPU между сессиями бесплатно (1.53 мс на слой хоть в одиночку, хоть в цепочке),
поэтому цепочка сессий эквивалентна по скорости, но компилируется целиком.
"""
import json, os, sys, numpy as np, torch, torch.nn as nn
from safetensors.torch import load_file
from transformers import Gemma3TextModel

# Оба пути — только из окружения, без умолчаний. Умолчание у OUT уже стоило
# одного бакета: сорвавшийся запуск экспорта под 512 молча записал слои
# поверх готового каталога 128, кэш там остался от прежнего графа, и сессия
# падала на загрузке с "cannot find producer".
ROOT = os.environ["SCS_EG_ROOT"]   # выгрузка embeddinggemma-300m (HF-формат)
OUT = os.environ["SCS_CHAIN_OUT"]  # куда класть цепочку, каталог должен быть пуст
L = int(sys.argv[1]) if len(sys.argv) > 1 else 128  # длина последовательности бакета
os.makedirs(OUT, exist_ok=True)
if any(f.endswith((".onnx", ".onnx.data")) for f in os.listdir(OUT)):
    sys.exit(f"в {OUT} уже лежат слои — экспорт затёр бы чужой бакет")

def fresh():
    return Gemma3TextModel.from_pretrained(ROOT, attn_implementation="eager", dtype=torch.float32).eval()

full = fresh()
NL = len(full.layers)
types = list(getattr(full.config, "layer_types", []))
print("слоёв:", NL, "| типы внимания:", types[:8], "...", flush=True)

# --- таблица токенов со встроенным embed_scale (см. export_eg2.py) ---
scale = float(full.embed_tokens.embed_scale)
np.save(os.path.join(OUT, "embed_table.npy"),
        (full.embed_tokens.weight.detach() * scale).numpy())
print(f"таблица сохранена, embed_scale={scale:.4f}", flush=True)

class Slice(nn.Module):
    """Один слой. Финальная норма модели выключена — она уходит в голову."""
    def __init__(s, i):
        super().__init__()
        m = fresh()
        m.layers = nn.ModuleList(list(m.layers)[i:i+1])
        m.config.num_hidden_layers = 1
        if types: m.config.layer_types = types[i:i+1]
        m.layers[0].layer_idx = 0
        if hasattr(m.layers[0], "self_attn"): m.layers[0].self_attn.layer_idx = 0
        m.norm = nn.Identity()
        s.m = m
    def forward(s, inputs_embeds, attention_mask):
        return s.m(inputs_embeds=inputs_embeds, attention_mask=attention_mask).last_hidden_state

class Head(nn.Module):
    """Финальная норма + mean-pooling + два Dense + L2."""
    def __init__(s):
        super().__init__()
        s.norm = fresh().norm
        d2 = json.load(open(f"{ROOT}/2_Dense/config.json")); d3 = json.load(open(f"{ROOT}/3_Dense/config.json"))
        s.dense2 = nn.Linear(d2["in_features"], d2["out_features"], bias=d2["bias"])
        s.dense3 = nn.Linear(d3["in_features"], d3["out_features"], bias=d3["bias"])
        for dense, path in ((s.dense2, "2_Dense"), (s.dense3, "3_Dense")):
            w = load_file(f"{ROOT}/{path}/model.safetensors")
            dense.weight.data = w[next(k for k in w if k.endswith("weight"))].float()
    def forward(s, hidden, attention_mask):
        h = s.norm(hidden)
        m = attention_mask.unsqueeze(-1).to(h.dtype)
        p = (h * m).sum(1) / m.sum(1).clamp(min=1e-9)
        o = s.dense3(s.dense2(p))
        return o / o.norm(dim=-1, keepdim=True).clamp(min=1e-12)

emb = torch.randn(1, L, 768); mask = torch.ones((1, L), dtype=torch.int64)
for i in range(NL):
    sl = Slice(i).eval()
    with torch.no_grad(): sl(emb, mask)
    torch.onnx.export(sl, (emb, mask), f"{OUT}/layer_{i:02d}.onnx",
                      input_names=["inputs_embeds", "attention_mask"], output_names=["out"],
                      dynamic_axes=None, opset_version=17, do_constant_folding=True)
    print("слой", i, "готов", flush=True)

head = Head().eval()
with torch.no_grad(): head(emb, mask)
torch.onnx.export(head, (emb, mask), f"{OUT}/head.onnx",
                  input_names=["hidden", "attention_mask"], output_names=["sentence_embedding"],
                  dynamic_axes=None, opset_version=17, do_constant_folding=True)
print("голова готова", flush=True)
