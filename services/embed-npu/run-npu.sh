#!/usr/bin/env bash
# Запуск эмбеддера на Ryzen AI NPU.
#
# Окружение здесь важнее самого вызова: Vitis AI EP лежит в venv, который
# ставит install_ryzen_ai.sh, а XRT добавляет свои библиотеки отдельным
# скриптом. Без второго сессия создаётся, но runner для DPU — нет.
set -eo pipefail

VENV="${SCS_RYZENAI_VENV:-$HOME/ryzenai/venv}"
[ -f "$VENV/bin/activate" ] || { echo "нет venv Ryzen AI: $VENV" >&2; exit 1; }

# shellcheck disable=SC1091
source "$VENV/bin/activate"
# shellcheck disable=SC1091
source /opt/xilinx/xrt/setup.sh >/dev/null

exec python "$(dirname "$(readlink -f "$0")")/server.py"
