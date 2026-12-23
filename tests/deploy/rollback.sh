#!/usr/bin/env bash
# Запуск из корня репозитория на Linux. SSH и HTTP заменены локальными функциями.
set -euo pipefail
scripts="$PWD/scripts/deploy"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
mkdir -p scripts dist
ln -s "$scripts" scripts/deploy
export DEPLOY_PATH="$tmp/site" RUNNER_TEMP="$tmp" GITHUB_STEP_SUMMARY="$tmp/summary"
export SITES="first.test second.test"

publish() {
  local archive="$tmp/uploads/$1.tar.gz" sha
  mkdir -p uploads "$DEPLOY_PATH"
  echo "<script src=\"/assets/index-$1.js\"></script>" > dist/index.html
  tar -czf "$archive" -C dist .
  sha="$(sha256sum "$archive" | cut -d' ' -f1)"
  bash scripts/deploy/remote-release.sh "$DEPLOY_PATH" "$archive" "$1" 5 "$sha"
}

ssh() {
  [[ $1 == -- ]] && shift || true   # CI передаёт «--» перед хостом (#118)
  [[ $# == 2 && $1 == test-server ]] || return 1
  bash -c "$2"
}
sleep() { :; }
curl() {
  local url="${!#}" current="$DEPLOY_PATH/current"
  echo "$url" >> "$RUNNER_TEMP/requests"
  case "$url" in
    https://*.test/) cat "$current/index.html" ;;
    https://second.test/fonts/*) [[ ${font_error:-0} == 0 ]] && echo '200 font/woff2' ;;
    https://first.test/assets/index-v9.js) echo '200 text/html' ;;
    https://*.test/assets/*.js) echo '200 text/javascript' ;;
    https://*.test/fonts/*) echo '200 font/woff2' ;;
    *) return 1 ;;
  esac
}
export -f ssh sleep curl

expect_failure() {
  if "$@" > "$tmp/expected-failure.log" 2>&1; then
    cat "$tmp/expected-failure.log" >&2
    echo "Ожидалась ошибка: $*" >&2
    exit 1
  fi
}

verify=(bash scripts/deploy/verify-release.sh)
rollback=(bash scripts/deploy/remote-rollback.sh "$DEPLOY_PATH")
current="$DEPLOY_PATH/current"
previous="$(publish v1)"
[[ -z $previous ]]
"${verify[@]}" v1 "$previous" -- test-server
[[ $(readlink "$current") == releases/v1 ]]

# Прежний выпуск после ручного отката старше пяти свежих. Уборка обязана его сохранить.
mkdir "$DEPLOY_PATH"/releases/v{2..7}
ln -sfnT "$DEPLOY_PATH/releases/v1" "$current"
previous="$(publish v9)"
[[ $previous == v1 && ! -d $DEPLOY_PATH/releases/v2 ]]
[[ $(readlink "$current") == releases/v9 ]]
[[ -s $DEPLOY_PATH/releases/v1/index.html ]]

# Сбой одного сайта, успешная проверка другого и повторная проверка обоих после отката.
: > requests
expect_failure "${verify[@]}" v9 "$previous" -- test-server
[[ $(readlink "$current") == releases/v1 ]]
[[ $(grep -c 'first.test/assets/index-v9.js' requests) == 5 ]]
grep -q 'second.test/assets/index-v9.js' requests
grep -q 'first.test/assets/index-v1.js' requests
grep -q 'second.test/assets/index-v1.js' requests

# Поздний откат не должен перетирать решение оператора.
ln -sfnT releases/v7 "$current"
expect_failure "${rollback[@]}" v9 v1
[[ $(readlink "$current") == releases/v7 ]]
expect_failure "${rollback[@]}" v7 missing
expect_failure "${rollback[@]}" v7 ../v1
[[ $(readlink "$current") == releases/v7 ]]

# Нельзя откатывать на пустой файл или на ссылку за пределы releases.
: > "$DEPLOY_PATH/releases/v5/index.html"
ln -s "$tmp/dist" "$DEPLOY_PATH/releases/foreign"
expect_failure "${rollback[@]}" v7 v5
expect_failure "${rollback[@]}" v7 foreign
[[ $(readlink "$current") == releases/v7 ]]

# Ошибка проверки архива не затрагивает текущую ссылку.
mkdir -p uploads
echo bad > uploads/invalid
expect_failure bash scripts/deploy/remote-release.sh "$DEPLOY_PATH" "$tmp/uploads/invalid" bad 5 wrong
[[ $(readlink "$current") == releases/v7 && ! -e $DEPLOY_PATH/releases/bad ]]

# Недоступность шрифта и после возврата отражается в сводке без второго отката.
ln -sfnT releases/v1 "$current"
previous="$(publish v10)"
[[ $previous == v1 ]]
: > "$GITHUB_STEP_SUMMARY"
export font_error=1
expect_failure "${verify[@]}" v10 "$previous" -- test-server
unset font_error
[[ $(readlink "$current") == releases/v1 ]]
[[ $(grep -c '❌ https://second.test' "$GITHUB_STEP_SUMMARY") == 2 ]]
[[ $(grep -c '↩' "$GITHUB_STEP_SUMMARY") == 1 ]]

# Первый выпуск: проверка падает, но возвращаться некуда.
export DEPLOY_PATH="$tmp/empty"
previous="$(publish v9)"
expect_failure "${verify[@]}" v9 "$previous" -- test-server
[[ $(readlink "$DEPLOY_PATH/current") == releases/v9 ]]
grep -q 'предыдущего выпуска нет' "$GITHUB_STEP_SUMMARY"

# Имя выпуска с ведущей точкой недопустимо: такой каталог выкладывается,
# но потом ломает откат и все последующие выкладки — отказывать надо на
# валидации имени, до любых действий (#133).
echo "<script src=\"/assets/index-dot.js\"></script>" > dist/index.html
mkdir -p uploads
tar -czf uploads/dot.tar.gz -C dist .
sha="$(sha256sum uploads/dot.tar.gz | cut -d' ' -f1)"
expect_failure bash scripts/deploy/remote-release.sh "$DEPLOY_PATH" "$tmp/uploads/dot.tar.gz" .bad 5 "$sha"
[[ ! -e $DEPLOY_PATH/releases/.bad && $(readlink "$DEPLOY_PATH/current") == releases/v9 ]]

# KEEP обязан быть положительным целым: иначе арифметика Bash превращает
# уборку в «удалить всё, кроме текущего и предыдущего» (#133).
mkdir -p uploads
tar -czf uploads/dot.tar.gz -C dist .
sha="$(sha256sum uploads/dot.tar.gz | cut -d' ' -f1)"
mkdir -p "$DEPLOY_PATH/releases/decoy"
expect_failure bash scripts/deploy/remote-release.sh "$DEPLOY_PATH" "$tmp/uploads/dot.tar.gz" v11 0 "$sha"
[[ -d $DEPLOY_PATH/releases/decoy && $(readlink "$DEPLOY_PATH/current") == releases/v9 ]]
mkdir -p uploads
tar -czf uploads/dot.tar.gz -C dist .
sha="$(sha256sum uploads/dot.tar.gz | cut -d' ' -f1)"
expect_failure bash scripts/deploy/remote-release.sh "$DEPLOY_PATH" "$tmp/uploads/dot.tar.gz" v11 abc "$sha"
[[ -d $DEPLOY_PATH/releases/decoy && ! -e $DEPLOY_PATH/releases/v11 ]]

# Битый симлинк current: внятная диагностика вместо молчаливого падения
# realpath -e под set -e, каталог выпуска откатывается (#133).
mkdir -p uploads
tar -czf uploads/dot.tar.gz -C dist .
sha="$(sha256sum uploads/dot.tar.gz | cut -d' ' -f1)"
ln -sfnT releases/gone "$DEPLOY_PATH/current"
expect_failure bash scripts/deploy/remote-release.sh "$DEPLOY_PATH" "$tmp/uploads/dot.tar.gz" v12 5 "$sha"
grep -q 'проверьте current' "$tmp/expected-failure.log"
[[ $(readlink "$DEPLOY_PATH/current") == releases/gone && ! -e $DEPLOY_PATH/releases/v12 ]]

echo "Проверки выкладки и отката прошли"
