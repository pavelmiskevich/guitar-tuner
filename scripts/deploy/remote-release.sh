#!/usr/bin/env bash
# Раскладка выпуска на сервере: исполняется на сервере через `ssh … bash -s`.
#
# Повторяет ручную процедуру из DEPLOYMENT.md: архив распаковывается в новый
# каталог выпуска, и только потом на него переставляется симлинк `current`.
# Пока симлинк не переставлен, сайт отдаёт прежний выпуск — упавшая на любом
# шаге выкладка ничего не ломает.
#
# В stdout возвращается только имя прежнего выпуска (пусто при первой выкладке).
# Аргументы:
#   1 — каталог проекта на сервере (<WEBROOT>)
#   2 — путь к загруженному архиву сборки
#   3 — имя выпуска (отметка времени и хэш коммита)
#   4 — сколько выпусков хранить (положительное целое, по умолчанию 5)
#   5 — ожидаемая SHA-256 архива; выкладка её всегда передаёт
#
# Права: если каталог проекта доступен пользователю на запись, sudo не нужен
# вовсе — это предпочтительная схема (отдельный пользователь выкладки без
# привилегий). Если каталог принадлежит root, как при ручной выкладке, команды
# идут через `sudo -n`: `-n` запрещает спрашивать пароль, иначе выкладка
# зависла бы до тайм-аута.
set -euo pipefail

WEBROOT="${1:?не задан каталог проекта}"
ARCHIVE="${2:?не задан путь к архиву}"
RELEASE="${3:?не задано имя выпуска}"
KEEP="${4:-5}"
EXPECTED_SHA="${5:-}"

case "$WEBROOT" in
  /*) ;;
  *) echo "каталог проекта должен быть абсолютным путём: $WEBROOT" >&2; exit 1 ;;
esac
# Единый с remote-rollback.sh и verify-release.sh шаблон: имя не может
# начинаться с точки — выпущенный такой каталог ломает откат и все
# последующие выкладки (#133).
if [[ ! $RELEASE =~ ^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$ ]]; then
  echo "недопустимое имя выпуска: $RELEASE" >&2
  exit 1
fi
# KEEP уходит в арифметику уборки: только положительное целое, иначе
# $((KEEP + 1)) вычисляет произвольное выражение и сносит старые выпуски (#133).
if [[ ! $KEEP =~ ^[1-9][0-9]*$ ]]; then
  echo "недопустимое число хранимых выпусков: $KEEP" >&2
  exit 1
fi

REL_DIR="$WEBROOT/releases/$RELEASE"

if [ -d "$WEBROOT" ] && [ -w "$WEBROOT" ]; then
  SUDO=""
else
  SUDO="sudo -n"
fi

CREATED=0
SWITCHED=0

# Архив удаляется всегда; недоделанный каталог выпуска — только если симлинк
# на него так и не переставили, иначе упавшие выкладки копились бы на диске.
cleanup() {
  rm -f "$ARCHIVE" 2>/dev/null || true
  # Архив лежит в одноразовом каталоге из mktemp -d; если это не так
  # (ручной запуск с архивом в /tmp), rmdir непустого каталога просто откажет.
  rmdir "$(dirname "$ARCHIVE")" 2>/dev/null || true
  if [ "$CREATED" = 1 ] && [ "$SWITCHED" = 0 ]; then
    $SUDO rm -rf "$REL_DIR"
  fi
}
trap cleanup EXIT

# Архив распаковывается с повышенными правами, поэтому до распаковки
# убеждаемся, что это тот самый файл, который собрал раннер: обычный файл,
# принадлежащий нам, с совпадающей контрольной суммой.
if [ -L "$ARCHIVE" ] || [ ! -f "$ARCHIVE" ] || [ ! -O "$ARCHIVE" ]; then
  echo "архив не является обычным файлом текущего пользователя: $ARCHIVE" >&2
  exit 1
fi
if [ -n "$EXPECTED_SHA" ]; then
  ACTUAL_SHA="$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    echo "контрольная сумма архива не совпадает — выкладка отменена" >&2
    exit 1
  fi
fi

$SUDO mkdir -p "$WEBROOT/releases"
# Блокировка общая для выкладки и отката.
exec 9<"$WEBROOT"
flock -w 15 9

if [ -e "$REL_DIR" ] || [ -L "$REL_DIR" ]; then
  echo "выпуск уже существует: $REL_DIR" >&2
  exit 1
fi

$SUDO mkdir -p "$REL_DIR"
CREATED=1
$SUDO tar -xzf "$ARCHIVE" -C "$REL_DIR" --no-same-owner --no-same-permissions

# Архив без index.html — признак битой сборки. Переставлять на него симлинк
# нельзя: сайт стал бы пустым.
if [ ! -s "$REL_DIR/index.html" ]; then
  echo "в выпуске нет index.html — симлинк не переставлен" >&2
  exit 1
fi

# Под sudo файлы из архива получили бы владельца с раннера сборки.
if [ -n "$SUDO" ]; then
  $SUDO chown -R root:root "$REL_DIR"
fi
$SUDO chmod -R u=rwX,go=rX "$REL_DIR"

# Ручной откат мог оставить абсолютную ссылку на выпуск любой давности.
previous=""
if [[ -L $WEBROOT/current || -e $WEBROOT/current ]]; then
  # Битый симлинк current: realpath -e под set -e прервал бы скрипт молча,
  # не дойдя до диагностики ниже — перехватываем ошибку и объясняем её (#133).
  if ! active="$(realpath -e "$WEBROOT/current")"; then
    echo "Нельзя определить предыдущий выпуск: проверьте current" >&2
    exit 1
  fi
  previous="${active##*/}"
  if [[ ! -L $WEBROOT/current || ! $previous =~ ^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$ ||
        $active != "$(realpath -e "$WEBROOT/releases")/$previous" || $previous == "$RELEASE" ]]; then
    echo "Нельзя определить предыдущий выпуск: проверьте current" >&2
    exit 1
  fi
fi

$SUDO ln -sfnT "releases/$RELEASE" "$WEBROOT/current"
SWITCHED=1
printf '%s\n' "$previous"
echo "выложено: $REL_DIR" >&2

# Ошибка уборки не должна помешать проверке сайтов и возможному откату.
cd "$WEBROOT/releases"
if ! find . -mindepth 1 -maxdepth 1 -type d -printf '%f\0' |
  sort -zr | tail -z -n "+$((KEEP + 1))" | while IFS= read -r -d '' old; do
  [[ $old == "$RELEASE" || $old == "$previous" ]] && continue
  $SUDO rm -rf -- "$old" || exit 1
  echo "удалён старый выпуск: $old" >&2
done; then
  echo "Не удалось завершить уборку старых выпусков" >&2
fi
