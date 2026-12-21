#!/usr/bin/env bash
# Проверка Caddy-блока из DEPLOYMENT.md на живом Caddy (ревью PR #150, #119):
# отсутствующие /assets/* и /fonts/* обязаны получать честный 404, а не
# index.html со статусом 200; существующий бандл и обычный маршрут SPA —
# работать как раньше. Блок берётся из документа, а не из копии, чтобы
# харнесс не разъехался с инструкцией.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
name="gt-caddy-check-$$"
work="$(mktemp -d)"
# docker — Windows-бина, mounts нужны в формате Windows: pwd -W есть только в Git Bash.
cd "$work"
workabs="$(pwd -W 2>/dev/null || pwd)"

cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  cd /
  rm -rf -- "$work"
}
trap cleanup EXIT

fail() { echo "Нарушение: $*" >&2; exit 1; }

if ! docker info >/dev/null 2>&1; then
  if [[ -n "${CI:-}" ]]; then fail "на CI ожидается docker для харнесса Caddy"; fi
  echo "docker недоступен — харнесс Caddy пропущен"
  exit 0
fi

webroot="$work/www/current"
mkdir -p "$webroot/assets" "$webroot/fonts"
printf '%s\n' '<html>страница</html>' > "$webroot/index.html"
printf '%s\n' 'console.log(1)' > "$webroot/assets/app-abc123.js"
printf 'woff2' > "$webroot/fonts/manrope.woff2"

# Первый блок caddyfile из документа: адрес сайта меняем на http://:8080,
# <WEBROOT> — на точку монтирования внутри контейнера.
awk '/^```caddyfile/{f=1;next} f&&/^```/{exit} f' "$root/DEPLOYMENT.md" > "$work/site.caddyfile"
[[ -s "$work/site.caddyfile" ]] || fail "в DEPLOYMENT.md не найден блок caddyfile"
{
  printf '%s\n' '{' '	auto_https off' '}' ''
  sed -e $'1s/^your-domain\\.com.*$/http:\\/\\/:8080 {/' -e 's|<WEBROOT>|/srv/site|g' "$work/site.caddyfile"
} > "$work/Caddyfile"

docker run -d --name "$name" \
  -p 127.0.0.1:8080:8080 \
  -v "$workabs/Caddyfile:/etc/caddy/Caddyfile:ro" \
  -v "$workabs/www:/srv/site:ro" \
  caddy:2 >/dev/null

# Один запрос возвращает и код, и Content-Type.
resp() { curl -s -o "$work/body" -w '%{http_code} %{content_type}' "http://127.0.0.1:8080$1" || echo '000 -'; }

ready=''
for _ in $(seq 30); do
  [[ "$(resp /)" == 200* ]] && { ready=1; break; }
  sleep 1
done
if [[ -z "$ready" ]]; then
  docker logs "$name" >&2 || true
  fail "Caddy не поднялся на :8080"
fi

check() {
  local path="$1" want_code="$2" want_type="$3"
  read -r code ctype <<<"$(resp "$path")"
  [[ "$code" == "$want_code" ]] || { docker logs "$name" >&2 || true; fail "$path: код $code (ожидался $want_code), тип '$ctype'"; }
  [[ -z "$want_type" || "$ctype" == *"$want_type"* ]] || fail "$path: тип '$ctype' (ожидался containing '$want_type')"
}

check /assets/absent.js 404 ''
check /fonts/absent.woff2 404 ''
check /assets/app-abc123.js 200 'javascript'
check /settings 200 'text/html'

echo "харнесс Caddy: 404 для отсутствующих ассетов и шрифтов, бандл и SPA-маршрут отдаются"
