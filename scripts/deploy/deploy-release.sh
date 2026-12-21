#!/usr/bin/env bash
# Шаг выкладки CI (шаг «Выкладка и проверка сайтов» в ci.yml). Запуск из корня
# репозитория: нужны каталог dist/ и скрипты раскладки. SSH берётся из PATH,
# поэтому тест tests/deploy/deploy-cleanup.sh подменяет его заглушкой (#145).
#
# Окружение: DEPLOY_HOST, DEPLOY_USER, DEPLOY_PATH, DEPLOY_PORT (можно не
# задавать), GITHUB_SHA, GITHUB_STEP_SUMMARY.
#
# Очистка временного каталога (ревью #145): rm получает только загруженный
# архив и освободившийся каталог. Путь участвует в очистке, лишь когда SSH
# вышел с нулевым кодом и вернул ровно одну строку по фиксированному шаблону
# mktemp: произвольный путь из ответа сервера — даже корректный абсолютный —
# под удаление не попадает. Ошибку загрузки до получения пути чинит сам
# сервер: его оболочка удаляет свой каталог и выходит с ненулевым кодом.
set -euo pipefail
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$script_dir/validate.sh"

: "${DEPLOY_HOST:?не задан хост}" "${DEPLOY_USER:?не задан пользователь}"
: "${DEPLOY_PATH:?не задан путь выкладки}" "${GITHUB_SHA:?не задан GITHUB_SHA}"
: "${GITHUB_STEP_SUMMARY:?не задан GITHUB_STEP_SUMMARY}"

port="${DEPLOY_PORT:-22}"
if ! is_safe_port "$port"; then
  echo "::error::DEPLOY_PORT должен быть целым числом"
  exit 1
fi
# Путь подставляется в команду на сервере — вся строка целиком (#118).
if ! is_safe_remote_path "$DEPLOY_PATH"; then
  echo "::error::DEPLOY_PATH должен быть абсолютным путём из латинских букв, цифр и символов . _ - / без сегментов .."
  exit 1
fi

release="$(date -u +%Y%m%d-%H%M%S)-${GITHUB_SHA::7}"
ssh_opts=(-i ~/.ssh/deploy_key -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=20)

test -s dist/index.html
tar -czf dist.tar.gz -C dist .
sha="$(sha256sum dist.tar.gz | cut -d' ' -f1)"

# Каталог для очистки появляется только после успешной загрузки и строгой
# проверки шаблона; до этого trap не удаляет ничего (#145).
remote_dir=""
cleanup_remote_dir() {
  [[ -n $remote_dir ]] || return 0
  # Удаляем ровно загруженный архив, затем пустой каталог: rmdir непустого
  # или несуществующего каталога просто откажет, trap это не ошибка (#145).
  ssh "${ssh_opts[@]}" -p "$port" -- "$DEPLOY_USER@$DEPLOY_HOST" \
    "rm -f -- $(sh_quote "$remote_dir/dist.tar.gz") && rmdir -- $(sh_quote "$remote_dir")" \
    >/dev/null 2>&1 || true
}
# При успехе remote-release.sh удаляет одноразовый каталог сам; trap
# подстраховывает отказ после загрузки — в пределах архива и пустого
# каталога из-под него (#118, ревью #145).
trap cleanup_remote_dir EXIT

# Архив кладётся не в общий /tmp под предсказуемым именем, а в одноразовый
# каталог 0700, созданный mktemp строго по фиксированному шаблону: серверная
# оболочка при любой своей ошибке убирает каталог сама и не печатает путь.
# Контрольная сумма сверяется перед распаковкой в remote-release.sh.
# «--» перед хостом: значение из секрета не должно разыменовываться ssh
# как опция вида -o… (#118).
upload_stdout="$(ssh "${ssh_opts[@]}" -p "$port" -- "$DEPLOY_USER@$DEPLOY_HOST" \
  'umask 077
   d=""
   trap '\''rc=$?; if [ "$rc" -ne 0 ] && [ -n "$d" ]; then rm -rf -- "$d"; fi'\'' EXIT
   d="$(mktemp -d /tmp/guitar-tuner-deploy.XXXXXX)" || exit 1
   cat > "$d/dist.tar.gz" || exit 1
   printf %s "$d"' < dist.tar.gz)" || {
  echo "::error::не удалось загрузить архив на сервер"
  exit 1
}
if ! is_deploy_tmp_dir "$upload_stdout"; then
  echo "::error::сервер вернул неожиданный путь временного каталога"
  exit 1
fi
remote_dir="$upload_stdout"

# Ответ сервера и значения из окружения уходят в удалённую команду
# только после проверки всей строки и кавычек sh_quote (#118).
previous="$(ssh "${ssh_opts[@]}" -p "$port" -- "$DEPLOY_USER@$DEPLOY_HOST" \
  "bash -s -- $(sh_quote "$DEPLOY_PATH") $(sh_quote "$remote_dir/dist.tar.gz") $(sh_quote "$release") 5 $(sh_quote "$sha")" < "$script_dir/remote-release.sh")"
echo "Выпуск «$release» выложен" >> "$GITHUB_STEP_SUMMARY"

bash "$script_dir/verify-release.sh" "$release" "$previous" \
  "${ssh_opts[@]}" -p "$port" -- "$DEPLOY_USER@$DEPLOY_HOST"
