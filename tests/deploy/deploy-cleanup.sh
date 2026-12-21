#!/usr/bin/env bash
# Регрессия к ревью #145: очистка временного каталога на сервере не должна
# получать rm -rf по произвольному пути из ответа SSH. Шаг выкладки запускается
# scripts/deploy/deploy-release.sh; тест подменяет ssh заглушкой и проверяет,
# какие удалённые команды ей реально передали. Запуск из корня репозитория
# (Linux CI и Git Bash на Windows).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

fail() { echo "Нарушение ревью #145: $*" >&2; exit 1; }

# Каталог запуска вне репозитория: архив и dist остаются в песочнице теста.
mkdir -p "$tmp/run/dist"
printf '%s\n' '<script src="/assets/index-abc123.js"></script>' > "$tmp/run/dist/index.html"

# --- Заглушка ssh: пишет каждую полученную удалённую команду и живёт по сценарию ---
mkdir -p "$tmp/bin"
cat > "$tmp/bin/ssh" <<'STUB'
#!/usr/bin/env bash
# Настоящий вызов выглядит так: ssh <ключи> -p <порт> -- user@host "<команда>".
# Удалённая команда — последний аргумент, его и записываем.
calls="${SSH_CALLS:?}"
cmd="${!#}"
# Команда загрузки многострочная — пишем одной строкой, переводы как \n.
printf '%s\n' "${cmd//$'\n'/\\n}" >> "$calls"
case "${SCENARIO:-}" in
  garbage)     printf '%s' '/fixture/tmp/../example'; exit 0 ;;
  absother)    printf '%s' '/srv/www'; exit 0 ;;
  multiline)   printf '%s\nlogin banner' '/tmp/guitar-tuner-deploy.AbC123'; exit 0 ;;
  uploadfail)  exit 9 ;;
  releasefail)
    case "$cmd" in
      *mktemp*) printf '%s' '/tmp/guitar-tuner-deploy.AbC123' ;;  # загрузка прошла
      *bash\ -s*) exit 7 ;;                                       # раскладка выпуска упала
      *) exit 0 ;;                                                # очистка
    esac ;;
  *) exit 8 ;;
esac
STUB
chmod +x "$tmp/bin/ssh"

run_scenario() {
  local scenario="$1" rc=0
  : > "$tmp/calls"
  (
    export PATH="$tmp/bin:$PATH" SCENARIO="$scenario" SSH_CALLS="$tmp/calls"
    export DEPLOY_HOST=example.test DEPLOY_USER=deployer DEPLOY_PORT=22 DEPLOY_PATH=/srv/site
    export GITHUB_SHA=0123456789abcdef0123456789abcdef01234567 GITHUB_STEP_SUMMARY="$tmp/summary"
    cd "$tmp/run"
    bash "$root/scripts/deploy/deploy-release.sh"
  ) > "$tmp/$scenario.log" 2>&1 || rc=$?
  [[ $rc -ne 0 ]] || fail "сценарий «$scenario»: шаг должен падать"
}

# Ошибочный ответ, посторонний абсолютный путь, лишний текст в выводе: шаг
# отклоняет путь и НЕ шлёт на сервер ни одной команды (первый вызов — загрузка,
# второго быть не должно; сервер чистит свой каталог сам при не нулевом коде).
for scenario in garbage absother multiline uploadfail; do
  run_scenario "$scenario"
  [[ "$(wc -l < "$tmp/calls")" -eq 1 ]] || \
    fail "сценарий «$scenario»: после отказа были ещё вызовы ssh: $(cat "$tmp/calls")"
done

# Сбой второй команды (раскладка выпуска): очистка удаляет только загруженный
# архив и затем пустой каталог через rmdir — ничего больше.
run_scenario releasefail
[[ "$(wc -l < "$tmp/calls")" -eq 3 ]] || \
  fail "ожидались загрузка, раскладка и очистка, получено: $(cat "$tmp/calls")"
expected_clean="rm -f -- '/tmp/guitar-tuner-deploy.AbC123/dist.tar.gz' && rmdir -- '/tmp/guitar-tuner-deploy.AbC123'"
[[ "$(tail -n 1 "$tmp/calls")" == "$expected_clean" ]] || \
  fail "команда очистки должна быть «$expected_clean», получено: $(tail -n 1 "$tmp/calls")"

echo "Проверки ревью #145 прошли"
