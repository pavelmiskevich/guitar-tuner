#!/usr/bin/env bash
# Харнесс Docker-проверок для DEPLOYMENT.md (ревью PR #151, issue #120):
#  A. живой Nginx на конфигурации из документа:
#     - отсутствующие /assets/*, /fonts/* и нехэшированные файлы — 404 БЕЗ
#       долгосрочного Cache-Control (с `always` ошибка кэшировалась на год);
#     - существующие файлы получают своё долгое кэширование;
#     - /sw.js и /manifest.json — no-store, SPA-маршрут — 200 с no-store;
#     - заголовки безопасности (включая CSP) доезжают и до 404 — у них always.
#  B. уборка старых выпусков из документа на фиктивном <WEBROOT> в контейнере:
#     блокировка удерживается от чтения current до конца уборки, активный
#     выпуск вне пятёрки свежих не удаляется, при ошибке readlink процедура
#     прерывается и не трогает выпуски.
#  C. процедура временного каталога из варианта A: фиксированный шаблон mktemp,
#     фильтр «ровно одна строка фиксированного формата», очистка rm архива +
#     rmdir (локальная симуляция без SSH).
#  D. вариант B (rsync): переключение current — одна цепочка с rsync, и при
#     коде передачи 22 current остаётся на прежнем выпуске (стенд с подставным
#     rsync в docker).
# Конфигурация и скрипты извлекаются из документа, а не из копий: харнесс не
# должен разъехаться с инструкцией.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
name="gt-nginx-check-$$"
work="$(mktemp -d)"
# docker — Windows-бина, mounts нужны в форме Windows: pwd -W есть то в Git Bash.
cd "$work"
workabs="$(pwd -W 2>/dev/null || pwd)"
port=18080
# Git Bash переписывает /srv/... в Windows-пути в аргументах docker — запрещаем.
export MSYS_NO_PATHCONV=1

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  cd /
  # Часть D: подставный rsync работает в контейнере от root и создаёт частичные
  # выпуски внутри монтируемого каталога — на Linux-раннере rm без прав на них
  # падает с Permission denied. Возвращаем права из того же docker (root) до удаления.
  docker run --rm -v "${workabs}:/w" ubuntu:24.04 chmod -R a+rwX /w >/dev/null 2>&1 || true
  rm -rf -- "$work"
}
trap cleanup EXIT

fail() { echo "Нарушение: $*" >&2; exit 1; }

if ! docker info >/dev/null 2>&1; then
  if [[ -n "${CI:-}" ]]; then fail "на CI ожидается docker для харнесса Nginx"; fi
  echo "docker недоступен — харнесс Nginx пропущен"
  exit 0
fi

# ---------- A. Nginx-конфигурация из документа ----------
# Первый ```nginx блок — snippet заголовков, второй — конфигурация сайта.
awk '/^```nginx/{f++; next} f==1&&/^```/{exit} f==1' "$root/DEPLOYMENT.md" > "$work/security-headers.conf"
awk '/^```nginx/{f++; next} f>=2&&/^```/{exit} f==2' "$root/DEPLOYMENT.md" > "$work/site.conf"
[[ -s "$work/security-headers.conf" ]] || fail "в DEPLOYMENT.md не найден snippet заголовков"
grep -q 'add_header Content-Security-Policy' "$work/security-headers.conf" || fail "snippet без CSP"
[[ -s "$work/site.conf" ]] || fail "в DEPLOYMENT.md не найдена конфигурация сайта nginx"

# Адаптируем под контейнер: http-порт вместо tls-сервера (слушать 443 без
# сертификатов Let's Encrypt nginx не может), IPv6-линии докеру не нужны,
# <WEBROOT> — точка монтирования внутри контейнера.
sed -i \
  -e '/ssl_certificate/d' \
  -e 's|listen 443 ssl http2;|listen '"$port"';|' \
  -e '/listen \[::]/d' \
  -e 's|<WEBROOT>|/srv|g' \
  "$work/site.conf"
grep -q "listen $port;" "$work/site.conf" || fail "не удалось адаптировать listen конфигурации из документа"

# Выпуск, на который смотрит current: корень монтируется только для чтения,
# поэтому симлинк current создаёт сам контейнер перед запуском nginx.
rel="20261221-120000"
relroot="$work/releases/$rel"
mkdir -p "$relroot/assets" "$relroot/fonts"
printf '%s\n' '<html>страница</html>' > "$relroot/index.html"
printf '%s\n' 'self.addEventListener("install",()=>{});' > "$relroot/sw.js"
printf '%s\n' '{"name":"gt"}' > "$relroot/manifest.json"
printf '%s\n' 'console.log(1)' > "$relroot/assets/app-abc123.js"
printf 'woff2' > "$relroot/fonts/manrope.woff2"

docker run -d --name "$name" \
  -p "127.0.0.1:$port:$port" \
  -v "$workabs/site.conf:/etc/nginx/conf.d/guitar-tuner.conf:ro" \
  -v "$workabs/security-headers.conf:/etc/nginx/snippets/security-headers.conf:ro" \
  -v "$workabs/releases:/srv/releases:ro" \
  nginx:1-alpine \
  sh -c "ln -sfn /srv/releases/$rel /srv/current && exec nginx -g 'daemon off;'" >/dev/null

# Ответ: код в stdout, заголовки в файл. curl — Windows-бина, пути файлов
# нужны в форме Windows (MSYS_NO_PATHCONV выше отключает автопреобразование).
probe() { curl -s -D "$workabs/h" -o "$workabs/b" -w '%{http_code}' "http://127.0.0.1:$port$1" || echo 000; }
hdr() {
  local want
  want="$(printf '%s' "$2" | tr 'A-Z' 'a-z')"
  tr -d '\r' < "$work/h" | awk -v h="$want" 'tolower($1)==h":" {sub(/^[^:]*:[ ]?/, ""); print; exit}'
}
check() { # path, ожидаемый код, подстрока Cache-Control (может быть пустой)
  local code cc
  code="$(probe "$1")"
  cc="$(hdr "$1" 'cache-control')"
  [[ "$code" == "$2" ]] || { docker logs "$name" >&2 || true; fail "$1: код $code (ожидался $2), Cache-Control: '$cc'"; }
  [[ -z "${3:-}" || "$cc" == *"$3"* ]] || fail "$1: Cache-Control '$cc' (ожидалась подстрока '$3')"
}

ready=''
for _ in $(seq 30); do
  [[ "$(probe /)" == 200 ]] && { ready=1; break; }
  sleep 1
done
[[ -n "$ready" ]] || { docker logs "$name" >&2 || true; fail "Nginx не поднялся на :$port"; }

# 1. отсутствующие файлы — честный 404, и на ошибке нет никакого long max-age
check /assets/absent.js 404 ''
cc="$(hdr /assets/absent.js 'cache-control')"
[[ "$cc" != *max-age* ]] || fail "/assets/absent.js: 404 с долгосрочным Cache-Control: '$cc'"
check /fonts/absent.woff2 404 ''
cc="$(hdr /fonts/absent.woff2 'cache-control')"
[[ "$cc" != *max-age* ]] || fail "/fonts/absent.woff2: 404 с долгосрочным Cache-Control: '$cc'"
check /icon-missing.ico 404 ''
cc="$(hdr /icon-missing.ico 'cache-control')"
[[ "$cc" != *max-age* ]] || fail "/icon-missing.ico: 404 с долгосрочным Cache-Control: '$cc'"

# 2. существующие файлы — своё долгое кэширование на месте
check /assets/app-abc123.js 200 'max-age=31536000'
cc="$(hdr /assets/app-abc123.js 'cache-control')"
[[ "$cc" == *immutable* ]] || fail "бандл без immutable: '$cc'"
[[ "$(hdr /assets/app-abc123.js 'content-type')" == *javascript* ]] || fail "бандл отдан не как javascript"
check /fonts/manrope.woff2 200 'max-age=2592000'

# 3. no-store для воркера и манифеста; SPA-маршрут попадает в location =
#    /index.html и получает no-store (регрессия точных location из #120)
check /sw.js 200 'no-store'
check /manifest.json 200 'no-store'
check /settings 200 'no-store'

# 4. заголовки безопасности доезжают до 404 (у них always остаётся)
check /assets/absent.js 404 ''
[[ "$(hdr /assets/absent.js 'x-content-type-options')" == nosniff ]] || fail "404 без nosniff"
[[ "$(hdr /assets/absent.js 'permissions-policy')" == *microphone* ]] || fail "404 без Permissions-Policy"
[[ "$(hdr /assets/absent.js 'content-security-policy')" == *"default-src 'self'"* ]] || fail "404 без CSP"

echo "A. Nginx из DEPLOYMENT.md: 404 без долгосрочного кэша, файлы с своим кэшем, no-store на месте, безопасность на 404"

# ---------- B. уборка старых выпусков из документа ----------
# Внутренний скрипт уборки — между heredoc-маркерами <<'EOF' ... EOF.
awk "/<<'EOF'/{h=1; next} h&&/^EOF\$/{exit} h" "$root/DEPLOYMENT.md" > "$work/cleanup.sh"
[[ -s "$work/cleanup.sh" ]] || fail "в DEPLOYMENT.md не найден скрипт уборки через heredoc"
grep -q 'readlink' "$work/cleanup.sh" || fail "скрипт уборки не читает current"
# блокировка держится самой удалённой командой от чтения current до конца
# уборки (bash -s под flock), а не берётся отдельным шагом
grep -qF 'sudo flock -w 15 <WEBROOT> bash -s' "$root/DEPLOYMENT.md" \
  || fail "уборка не выполняется целиком под flock <WEBROOT>"
sed -e 's|<WEBROOT>|/srv/site|g' "$work/cleanup.sh" > "$work/cleanup-server.sh"

# Сценарий 1: откатил на старый выпуск (второй сверху снизу), он вне пятёрки
# свежих — уборка обязана его пощадить и снести только хвост.
mkweb() {
  local dir="$1" n
  mkdir -p "$dir/releases"
  for n in 1 2 3 4 5 6 7; do mkdir -p "$dir/releases/20261201-00000$n"; done
}
mkweb "$work/www-b"
printf '20261201-000002' > "$work/www-b/current-target"
docker run --rm \
  -v "$workabs/www-b:/srv/site" \
  ubuntu:24.04 \
  bash -c 'ln -sfn /srv/site/releases/20261201-000002 /srv/site/current.link && mv /srv/site/current.link /srv/site/current'
docker run --rm -i \
  -v "$workabs/www-b:/srv/site" \
  ubuntu:24.04 \
  flock -w 15 /srv/site bash -s < "$work/cleanup-server.sh" > "$work/clean-out"
left="$(find "$work/www-b/releases" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort)"
expected="$(printf '%s\n' 20261201-000002 20261201-000003 20261201-000004 20261201-000005 20261201-000006 20261201-000007)"
[[ "$left" == "$expected" ]] || fail "уборка снесла не то: осталось '$left', ожидалось '$expected'"

# Сценарий 2: current отсутствует (readlink даёт ошибку) — процедура обязана
# прерваться и не удалить ни одного выпуска.
mkweb "$work/www-c"
if docker run --rm -i \
  -v "$workabs/www-c:/srv/site" \
  ubuntu:24.04 \
  flock -w 15 /srv/site bash -s < "$work/cleanup-server.sh" >/dev/null 2>&1; then
  fail "уборка не прервалась при ошибке readlink"
fi
left_c="$(find "$work/www-c/releases" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort | wc -l)"
[[ "$left_c" == 7 ]] || fail "при ошибке readlink удалены выпуски: $left_c из 7"

echo "B. уборка из DEPLOYMENT.md: активный выпуск вне пятёрки пощажен, readlink с ошибкой прерывает процедуру"

# ---------- C. временный каталог из варианта A ----------
# Симуляция без SSH: mktemp по шаблону из документа, фильтр формата, очистка.
pattern='^/tmp/gt-deploy\.[A-Za-z0-9]{6}$'
grep -Eq "mktemp -d /tmp/gt-deploy\.XXXXXX" "$root/DEPLOYMENT.md" || fail "в варианте A нет mktemp с фиксированным шаблоном gt-deploy.XXXXXX"
tmpd="$(mktemp -d /tmp/gt-deploy.XXXXXX)"
[[ "$tmpd" =~ $pattern ]] || fail "шаблон mktemp не проходит фильтр формата: '$tmpd'"
printf 'arch' > "$tmpd/dist.tar.gz"
rm -f "$tmpd/dist.tar.gz"
rmdir "$tmpd" || fail "rmdir не смог убрать опустевший каталог раскладки"
for bad in '' '/tmp/gt-deploy.abc12'$'\n''extra' '/tmp/gt-deploy.ab' '/tmp/dist.tar.gz' '/tmp/gt-deploy.abc123/../evil'; do
  [[ "$bad" =~ $pattern ]] && fail "фильтр формата пропустил: '$bad'"
done

echo "C. раскладка из варианта A: фиксированный шаблон, фильтр и очистка rm+rmdir работают"

# ---------- D. вариант B: переключение current только после успешного rsync ----------
# Текст варианта B берётся из документа; ssh и rsync на стенде — подставные,
# но форма связки та же: передача с кодом 22 и переключение, до которого дело
# доходит только при нулевом коде первой команды.
awk '/^### Вариант B/{f=1;next} f&&!inb&&/^```bash/{inb=1;next} inb&&/^```/{exit} inb' \
  "$root/DEPLOYMENT.md" | tr -d '\r' > "$work/variantB.sh"
[[ -s "$work/variantB.sh" ]] || fail "в DEPLOYMENT.md не найден вариант B"
# rsync обязан продолжаться командой (перенос строки), а ssh — идти по && этой команды
grep -Eq 'rsync.*\\$' "$work/variantB.sh" || fail "вариант B: rsync не продолжает команду (обрыв не перехватывается)"
grep -Eq '&&[[:space:]]*ssh' "$work/variantB.sh" || fail "вариант B: ssh не связан с rsync через &&"
# прежняя форма — отдельная ssh-команда сразу после rsync — не должна вернуться
if grep -Eq '^ssh -p <PORT> <USER' "$work/variantB.sh"; then
  fail "вариант B: ssh снова идёт отдельной командой после rsync"
fi

# rsync, который создал каталог и «оборвался» с кодом 22 (как при обрыве
# связи). Заглушка лежит ВНУТРИ монтируемого каталога: на /w монтируется
# только www-d, и заглушка рядом с ним недоступна контейнеру — сценарии
# «зеленеют» ложно (код 127 вместо 22, ln -sfnT допускает отсутствующую
# цель). Вызов через bash — чтобы код возврата не зависел от бита исполнения
# на монтировании; stderr не глушится, код передачи проверяется в каждом
# сценарии, вместе с частичным index.html (#120, ревью #151).
webd="$work/www-d"
mkdir -p "$webd/releases/old"
cat > "$webd/fake-rsync" <<'EOS'
#!/usr/bin/env bash
dest="${@: -1}"
mkdir -p "$dest"
printf 'partial\n' > "$dest/index.html"
exit 22
EOS
docker run --rm -v "${workabs}/www-d:/w" ubuntu:24.04 bash -c 'ln -sfnT /w/releases/old /w/current' >/dev/null

# Форма «отдельными командами» (как в прежнем варианте B) — при том же сбое
# ssh-шаг успешно переключает current на неполный выпуск: воспроизводим риск.
cat > "$work/vb-old.sh" <<'EOS'
bash /w/fake-rsync -avz /w/releases/old/ /w/releases/broken/
echo "kod: $?"
flock -w 15 /w ln -sfnT /w/releases/broken /w/current
echo "itog: $(basename "$(readlink /w/current)")"
EOS
# Та же передача, но переключение внутри одной цепочки && (форма из документа):
# при коде 22 до переключения дело не доходит, current остаётся на old.
cat > "$work/vb-new.sh" <<'EOS'
ln -sfnT /w/releases/old /w/current
bash /w/fake-rsync -avz /w/releases/old/ /w/releases/broken2/ \
  && flock -w 15 /w ln -sfnT /w/releases/broken2 /w/current
echo "kod: $?"
echo "itog: $(basename "$(readlink /w/current)")"
EOS
out="$(docker run --rm -i -v "${workabs}/www-d:/w" ubuntu:24.04 bash -s < "$work/vb-old.sh")"
[[ "$out" == *"kod: 22"* ]] || fail "часть D (отдельные команды): передача не вернула 22 ('$out') — заглушка не сработала"
[[ -f "$webd/releases/broken/index.html" ]] || fail "часть D (отдельные команды): неполный выпуск не создан — сравнение ссылок было бы ложным"
[[ "$out" == *"itog: broken" ]] || fail "прежний риск не воспроизвёлся: отдельные команды не повесили current на неполный выпуск ('$out')"
out="$(docker run --rm -i -v "${workabs}/www-d:/w" ubuntu:24.04 bash -s < "$work/vb-new.sh")"
[[ "$out" == *"kod: 22"* ]] || fail "часть D (цепочка из документа): передача не вернула 22 ('$out') — заглушка не сработала"
[[ -f "$webd/releases/broken2/index.html" ]] || fail "часть D (цепочка из документа): каталог передачи не создан — сравнение ссылок было бы ложным"
[[ "$out" == *"itog: old" ]] || fail "вариант B: после кода rsync 22 current переключился ('$out'), ожидался прежний выпуск"

echo "D. вариант B: при ненулевом коде rsync current остаётся на прежнем выпуске"
echo "харнесс Nginx/выкладки: все проверки зелёные"
