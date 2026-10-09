#!/usr/bin/env bash
# Ночной супервизор holo-messenger.
# Перезапускает сессию, пока она не доработает смену или не кончится время.
#
# Запуск:   tmux new -s night -d './.night/night.sh'
# Смотреть: tmux attach -t night
# Остановить: touch ./.night/STOP

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NIGHT_DIR="$ROOT/.night"
PROMPT="$NIGHT_DIR/night-prompt.md"
LOG="$NIGHT_DIR/supervisor.log"
STOP="$NIGHT_DIR/STOP"

# Сколько часов работать и сколько раз перезапускать
MAX_HOURS="${MAX_HOURS:-9}"
MAX_RUNS="${MAX_RUNS:-40}"
COOLDOWN="${COOLDOWN:-20}"

mkdir -p "$NIGHT_DIR"

say() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" | tee -a "$LOG"; }

if [[ ! -f "$PROMPT" ]]; then
  say "ОШИБКА: не найден $PROMPT"
  exit 1
fi

if ! command -v claude >/dev/null 2>&1; then
  say "ОШИБКА: claude не найден в PATH"
  exit 1
fi

cd "$ROOT" || exit 1

BRANCH="night/$(date '+%Y-%m-%d')"
CURRENT="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?')"

if [[ "$CURRENT" != "$BRANCH" ]]; then
  if git show-ref --verify --quiet "refs/heads/$BRANCH"; then
    git switch "$BRANCH" || { say "ОШИБКА: не удалось переключиться на $BRANCH"; exit 1; }
  else
    git switch -c "$BRANCH" || { say "ОШИБКА: не удалось создать $BRANCH"; exit 1; }
  fi
fi

say "=== смена начата ==="
say "корень:  $ROOT"
say "ветка:   $(git rev-parse --abbrev-ref HEAD)"
say "лимиты:  ${MAX_HOURS} ч, ${MAX_RUNS} запусков"

DEADLINE=$(( $(date +%s) + MAX_HOURS * 3600 ))
RUN=0

while true; do
  if [[ -f "$STOP" ]]; then
    say "найден файл STOP — останавливаюсь"
    break
  fi

  if (( $(date +%s) >= DEADLINE )); then
    say "время смены вышло"
    break
  fi

  RUN=$(( RUN + 1 ))
  if (( RUN > MAX_RUNS )); then
    say "исчерпан лимит запусков"
    break
  fi

  say "--- запуск #$RUN ---"

  # --continue подхватывает предыдущую сессию, если она была
  CONT=""
  (( RUN > 1 )) && CONT="--continue"

  set +e
  claude -p "$(cat "$PROMPT")" \
    $CONT \
    --permission-mode acceptEdits \
    --dangerously-skip-permissions=false \
    >>"$NIGHT_DIR/run-$RUN.log" 2>&1
  CODE=$?
  set -e

  say "запуск #$RUN завершён с кодом $CODE"

  if [[ -f "$NIGHT_DIR/DONE" ]]; then
    say "найден файл DONE — смена закончена досрочно"
    break
  fi

  sleep "$COOLDOWN"
done

say "=== смена завершена, запусков: $RUN ==="

if [[ -f "$NIGHT_DIR/REPORT.md" ]]; then
  say "отчёт готов: .night/REPORT.md"
else
  say "ВНИМАНИЕ: отчёта нет, смотри .night/journal.md"
fi
