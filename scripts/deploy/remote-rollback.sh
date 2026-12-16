#!/usr/bin/env bash
# Запускается через SSH. В stdout отдаём index.html для повторной проверки с раннера.
set -euo pipefail

webroot="${1:?не задан каталог проекта}"
failed="${2:?не задан неудачный выпуск}"
previous="${3:?не задан предыдущий выпуск}"

if [[ $webroot != /* || ! $failed =~ ^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$ ||
      ! $previous =~ ^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$ || $previous == "$failed" ]]; then
  echo "Недопустимые параметры отката" >&2
  exit 1
fi

cd "$webroot"
exec 9<.
flock -w 15 9

# За время проверки сайтов оператор мог уже переключить current вручную.
if [[ ! -L current || -L releases/$failed ||
      $(realpath -e current) != "$(realpath -e releases)/$failed" ]]; then
  echo "Откат отменён: current больше не указывает на неудачный выпуск" >&2
  exit 1
fi

target="releases/$previous"
if [[ -L $target || ! -f $target/index.html || ! -s $target/index.html || -L $target/index.html ]]; then
  echo "Откат отменён: предыдущий выпуск недоступен или повреждён" >&2
  exit 1
fi

if [[ -w . ]]; then
  ln -sfnT "$target" current
else
  sudo -n ln -sfnT "$target" current
fi
cat "$target/index.html"
