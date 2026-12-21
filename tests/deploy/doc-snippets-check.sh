#!/usr/bin/env bash
# Синтаксис командных блоков DEPLOYMENT.md (ревью PR #151, #120): правки
# ручной выкладки, уборки и варианта B должны расходиться у пользователя, а не
# падать на разрыве кавычек. bash -n — по каждому ```bash-блоку; PowerShell-
# блоки — парсером PowerShell, когда он есть на машине (на Linux-раннере CI
# их проверяет человек, следующий по инструкции, либо пропускаются).
# Заполнители <PORT>/<WEBROOT> парсеру не мешают: это аргументы и подстановки.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'cd / && rm -rf -- "$work"' EXIT

fail() { echo "Нарушение: $*" >&2; exit 1; }

doc="$root/DEPLOYMENT.md"
awk -v dir="$work" '
  /^```bash$/      { n++; ext = "sh";  f = 1; next }
  /^```powershell$/ { n++; ext = "ps1"; f = 1; next }
  f && /^```$/     { f = 0; next }
  f                { print > (dir "/blk" n "." ext) }
' "$doc"

# Заполнители вида <PORT>/<USER>/<WEBROOT> оба парсера читают как редиректы —
# заменяем их безобидными токенами, синтаксис проверяем по остальному коду.
for f in "$work"/blk*.sh "$work"/blk*.ps1; do
  [[ -e "$f" ]] || continue
  sed -i -E 's/<([^<>[:space:]]+)>/P_\1/g' "$f"
done

bashn=0
for f in "$work"/blk*.sh; do
  [[ -e "$f" ]] || continue
  bash -n "$f" || fail "не разобран bash-блок $(basename "$f") из DEPLOYMENT.md"
  bashn=$((bashn + 1))
done
(( bashn >= 5 )) || fail "из документа извлечено лишь $bashn bash-блоков — извлечение сломалось?"

if command -v pwsh >/dev/null 2>&1; then psbin=pwsh
elif command -v powershell.exe >/dev/null 2>&1; then psbin=powershell.exe
else psbin=''
fi
psn=0
if [[ -n "$psbin" ]]; then
  for f in "$work"/blk*.ps1; do
    [[ -e "$f" ]] || continue
    fwin="$(cygpath -w "$f" 2>/dev/null || printf '%s' "$f")"
    "$psbin" -NoProfile -Command \
      "\$t = [IO.File]::ReadAllText('$fwin'); \$e = \$null; [System.Management.Automation.Language.Parser]::ParseInput(\$t, [ref]\$null, [ref]\$e) > \$null; if (\$e.Count) { \$e | ForEach-Object { \$_.Message }; exit 1 }" \
      || fail "не разобран powershell-блок $(basename "$f") из DEPLOYMENT.md"
    psn=$((psn + 1))
  done
else
  echo "PowerShell на этой машине нет — powershell-блоки пропущены"
fi
[[ $psn -ge 1 || -z "$psbin" ]] || fail "из документа не извлечено ни одного powershell-блока"

echo "синтаксис команд DEPLOYMENT.md: bash-блоков — $bashn, powershell-блоков — $psn, замечаний нет"
