#!/usr/bin/env bash
# Регрессионные проверки #118: значения, попадающие в удалённую команду ssh,
# валидируются целиком (а не построчно, как grep -Eq) и экранируются так, что
# не способны выйти из кавычек. Запуск из корня репозитория (Linux CI и Git Bash
# на Windows). SSH и HTTP заменены локальными функциями.
set -euo pipefail
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

source scripts/deploy/validate.sh

fail() { echo "Нарушение #118: $*" >&2; exit 1; }
ok() { "$@" || fail "ожидался успех: $*"; }
no() { if "$@"; then fail "ожидался отказ: $*"; fi; }

q="'"
payload="/srv/site$q ; touch $tmp/pwned ; $q"

# --- Путь: только один, целиком, без переходов .. и переносов строк ---
ok is_safe_remote_path /var/www/site
ok is_safe_remote_path /tmp/tmp.AbC123
no is_safe_remote_path ''
no is_safe_remote_path 'srv/site'
no is_safe_remote_path $'/var/www/site\n/var/www/evil'
no is_safe_remote_path "$payload"
no is_safe_remote_path /srv/site/../.ssh
no is_safe_remote_path /srv/site/..

# --- Порт: только число ---
ok is_safe_port 22
ok is_safe_port 2222
no is_safe_port '22; touch pwned'
no is_safe_port $'22\n22'
no is_safe_port ''

# --- Ответ об одноразовом каталоге: ровно одна строка фиксированного шаблона (ревью #145) ---
ok is_deploy_tmp_dir /tmp/guitar-tuner-deploy.AbC123
no is_deploy_tmp_dir /srv/www                              # корректный абсолютный путь — не наш шаблон
no is_deploy_tmp_dir /tmp/guitar-tuner-deploy.AbC12        # mktemp даёт ровно шесть символов
no is_deploy_tmp_dir /tmp/guitar-tuner-deploy.AbC1234
no is_deploy_tmp_dir /tmp/guitar-tuner-deploy.AbC123/
no is_deploy_tmp_dir $'/tmp/guitar-tuner-deploy.AbC123\nlogin banner'
no is_deploy_tmp_dir '/tmp/guitar-tuner-deploy.AbC123 ; rm -rf /'
no is_deploy_tmp_dir ''

# --- Кавычки: значение доезжает до удалённой оболочки целым и не исполняется ---
quoted="$(sh_quote "$payload")"
restored="$(bash -c "v=$quoted; printf %s \"\$v\"")"
[[ $restored == "$payload" ]] || fail 'кавычки исказили значение'
[[ ! -e $tmp/pwned ]] || fail 'кавычки позволили исполнить команду'

# --- verify-release.sh обязан сам отклонить грязный DEPLOY_PATH, а не слать его на сервер ---
export RUNNER_TEMP="$tmp" GITHUB_STEP_SUMMARY="$tmp/summary" SITES='bad.test'
export DEPLOY_PATH="$payload"
: > "$GITHUB_STEP_SUMMARY"

curl() { return 22; }                       # оба сайта недоступны — начинается откат
sleep() { :; }
ssh() { local last="${!#}"; bash -c "$last"; }   # «сервер» выполняет полученную строку команды
export -f curl sleep ssh

exit_code=0
bash scripts/deploy/verify-release.sh v-new v-prev -- test-server > "$tmp/verify.log" 2>&1 || exit_code=$?
[[ $exit_code -ne 0 ]] || fail 'verify-release.sh должен падать при недопустимом DEPLOY_PATH'
[[ ! -e $tmp/pwned ]] || fail 'DEPLOY_PATH ушёл на сервер исполняемой командой'
grep -q 'недопустимый путь выкладки' "$tmp/summary" || fail 'в сводке нет отказа по пути выкладки'

echo "Проверки #118 прошли"
