#!/usr/bin/env bash
# На раннере. После двух имён выпусков идут те же аргументы SSH, что при выкладке.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/validate.sh"
release="${1:?не задан выпуск}"
previous="$2"
shift 2

bundle() {
  grep -oE 'assets/index-[a-zA-Z0-9_-]+\.js' | head -n 1
}

# При отсутствии файла Caddy может вернуть index.html со статусом 200.
check_asset() {
  local response
  response="$(curl -fsS --max-time 8 -o /dev/null -w '%{http_code} %{content_type}' "$1")" &&
    [[ $response == '200 '* && $response != *text/html* ]]
}

check_site() {
  local site="$1" expected="$2" actual attempt
  for attempt in 1 2 3 4 5; do
    if actual="$(curl -fsS --max-time 8 "https://$site/" | bundle)" &&
       [[ $actual == "$expected" ]] &&
       check_asset "https://$site/$expected" &&
       check_asset "https://$site/fonts/manrope-cyrillic.woff2"; then
      return 0
    fi
    echo "$site, попытка $attempt: не удалось подтвердить $expected"
    if (( attempt < 5 )); then sleep 5; fi
  done
  return 1
}

report() {
  echo "$1" | tee -a "$GITHUB_STEP_SUMMARY"
}

check_sites() {
  local expected site failed=0
  if ! expected="$(bundle < "$1")" || [[ -z $expected ]]; then
    report "❌ В сборке не найден бандл"
    return 1
  fi

  for site in ${SITES:?не заданы адреса сайтов}; do
    if check_site "$site" "$expected"; then
      report "✅ https://$site отдаёт $expected"
    else
      echo "::error::https://$site не прошёл проверку выпуска ($expected)"
      report "❌ https://$site не прошёл проверку выпуска ($expected)"
      failed=1
    fi
  done
  return "$failed"
}

if check_sites dist/index.html; then
  exit 0
fi

# Не подставляем произвольный ответ сервера в команду SSH.
if [[ -z $previous ]]; then
  report "⚠️ Откат невозможен — предыдущего выпуска нет."
  exit 1
elif [[ ! $previous =~ ^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$ || ! $release =~ ^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$ ]]; then
  report "❌ Откат отменён — недопустимое имя выпуска."
  exit 1
elif ! is_safe_remote_path "${DEPLOY_PATH-}"; then
  report "❌ Откат отменён — недопустимый путь выкладки."
  exit 1
fi

# Значения проверены выше; кавычки — вторая линия защиты (#118).
rollback="bash -s -- $(sh_quote "$DEPLOY_PATH") $(sh_quote "$release") $(sh_quote "$previous")"
# Аргументы подставляет раннер. Путь проверен здесь и в CI, имена — выше.
# shellcheck disable=SC2029
if ssh "$@" "$rollback" < scripts/deploy/remote-rollback.sh > "$RUNNER_TEMP/previous.html"; then
  report "↩️ Ссылка current возвращена на «$previous». Повторная проверка сайтов"
  check_sites "$RUNNER_TEMP/previous.html"
else
  report "❌ Не удалось подтвердить откат на «$previous». Проверьте current."
fi

# Даже успешный откат означает, что новый выпуск не прошёл проверку.
exit 1
