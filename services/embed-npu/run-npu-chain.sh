#!/usr/bin/env bash
# Запуск эмбеддера на Ryzen AI NPU (цепочка сессий).
#
# Окружение важнее самого вызова: Vitis AI EP живёт в venv, который ставит
# install_ryzen_ai.sh, XRT добавляет свои библиотеки отдельным скриптом, а
# libflexmlrt.so линкуется с libpython3.12.so.1.0 — без неё сессия создаётся,
# компиляция проходит, и всё падает уже на создании runner'а.
set -eo pipefail

VENV="${SCS_RYZENAI_VENV:-$HOME/ryzenai/venv}"
PYLIB="${SCS_PYTHON312_LIB:-$HOME/.local/share/python3.12/lib}"
[ -f "$VENV/bin/activate" ] || { echo "нет venv Ryzen AI: $VENV" >&2; exit 1; }

# shellcheck disable=SC1091
source "$VENV/bin/activate"
# shellcheck disable=SC1091
source /opt/xilinx/xrt/setup.sh >/dev/null
export LD_LIBRARY_PATH="$PYLIB:$LD_LIBRARY_PATH"

cd "$(dirname "$(readlink -f "$0")")"
exec python server_chain.py
