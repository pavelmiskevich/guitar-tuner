# 🚀 Инструкция по сборке и деплою (Production Deployment Guide)

В данном руководстве описан процесс подготовки, сборки и развертывания веб-приложения на production-сервер (VPS / VDS) под управлением Linux с любым современным веб-сервером (Caddy, Nginx, Apache).

---

## 📋 Требования к окружению

### На машине разработчика:
* **Node.js**: версия `20.19+` или `22.12+` (LTS)
* **npm**: версия `10+`
* **SSH-клиент**: `ssh`, `scp` или `rsync`

### На сервере (VPS):
* Любой дистрибутив Linux (Ubuntu, Debian, AlmaLinux и др.)
* Веб-сервер: **Caddy** (рекомендуется для автоматического SSL) или **Nginx**
* Настроенный доступ по SSH (по паролю или SSH-ключам)

---

## 🛠️ Шаг 1. Локальная сборка проекта

Перед развертыванием необходимо проверить проект тестами и собрать оптимизированный статический бандл.

1. Установите зависимости:
   ```bash
   npm install
   ```

2. Запустите автоматические тесты (DSP, синтезаторы, теория музыки):
   ```bash
   npm test
   ```

3. Выполните сборку продакшн-бандла:
   ```bash
   npm run build
   ```
   В результате сборки в корне проекта появится папка `dist/` со статическими оптимизированными файлами (`index.html`, `assets/*.js`, `assets/*.css`, `fonts/*.woff2`, `sw.js`, `manifest.json` и др.).

   Приложение не обращается ни к одному стороннему хосту: шрифты лежат в `public/fonts/`
   и попадают в сборку (см. `src/ui/fonts.css`). Если каталог `fonts/` не доехал на
   сервер, интерфейс отрисуется системным шрифтом.

---

## 📦 Шаг 2. Доставка файлов на сервер (Deploy)

Сборка выкладывается **атомарно**: каждая версия распаковывается в собственный
каталог выпуска, и только потом на него переставляется симлинк `current`, на
который смотрит веб-сервер. Подмена симлинка происходит между запросами, поэтому
посетитель никогда не увидит полураспакованный сайт.

Раскладка на сервере (`<WEBROOT>` — каталог проекта, например `/var/www/guitar-tuner`):

```
<WEBROOT>/
├── current -> releases/20260816-223307   # симлинк, его переставляет выкладка
└── releases/
    ├── 20260816-223307/                  # index.html, assets/, fonts/, sw.js …
    └── 20260815-201530/                  # предыдущий выпуск — готовый откат
```

### Вариант A. Через архив tar (рекомендуемый)

> **Распаковывать только через `sudo`.** Каталоги под `<WEBROOT>` принадлежат
> `root`, и `tar` без прав суперпользователя не может выставить им режим и время —
> он валится с `Cannot change mode ... Operation not permitted` (код возврата 2)
> **уже после** записи файлов. Со стороны это выглядит как «деплой упал», хотя
> файлы частично обновились. Флаги `--no-same-permissions` не помогают: на
> существующие каталоги они не влияют.

> **Каждый выпуск — в чистый каталог.** Имена бандлов содержат хэш содержимого,
> поэтому распаковка поверх старого выпуска не удаляла бы предыдущие сборки —
> они копились бы годами. При выкладке в новый каталог этой проблемы нет вовсе.

**PowerShell (Windows):**
```powershell
# 1. Упаковка папки dist
tar -czf dist.tar.gz -C dist .

# 2. Временный каталог на сервере: mktemp с фиксированным префиксом даёт
#    непредсказуемое имя, umask 077 закрывает доступ остальным пользователям.
#    Предсказуемый /tmp/dist.tar.gz кто-то из локальных пользователей может
#    подменить симлинком, пока архив там лежит, и sudo tar распакует его куда
#    угодно (#120). STDOUT SSH подставляется в следующие команды, включая
#    очистку, поэтому проверяем код завершения и ровно одну строку фиксированного
#    формата: лишняя строка при входе или ошибка mktemp не разобьют пути (#120).
$MK = @(ssh -p <PORT> <USER>@<SERVER_IP> "umask 077; mktemp -d /tmp/gt-deploy.XXXXXX")
if ($LASTEXITCODE -ne 0) { throw "ssh с mktemp завершился с кодом $LASTEXITCODE — раскладки нет" }
if ($MK.Count -ne 1 -or $MK[0] -notmatch '^/tmp/gt-deploy\.[A-Za-z0-9]{6}$') { throw "непредвиденный ответ ssh: $($MK -join ' | ')" }
$TMPD = $MK[0]

# 3. Копирование архива в этот каталог: без успешного scp распаковывать нечего
scp -P <PORT> dist.tar.gz <USER>@<SERVER_IP>:"$TMPD/dist.tar.gz"
if ($LASTEXITCODE -ne 0) { throw "scp завершился с кодом $LASTEXITCODE — распаковка не начата" }

# 4. Распаковка в новый выпуск и атомарное переключение симлинка.
#    flock — тот же блокировочный файл, что у CI-выкладки и отката: параллельная
#    выкладка не перемнёт симлинк в гонке (#120). ln -sfnT — с -T, иначе линк
#    спрячется внутрь каталога, куда вёл предыдущий линк. Очистка — конкретный
#    архив и rmdir освободившегося каталога (rmdir не тронет чужое содержимое),
#    а не rm -rf по пути из SSH (#120).
ssh -p <PORT> <USER>@<SERVER_IP> "set -e; REL=<WEBROOT>/releases/`$(date +%Y%m%d-%H%M%S); sudo mkdir -p `$REL; sudo tar -xzf '$TMPD/dist.tar.gz' -C `$REL; sudo chown -R root:root <WEBROOT>; sudo flock -w 15 <WEBROOT> ln -sfnT `$REL <WEBROOT>/current; rm -f '$TMPD/dist.tar.gz'; rmdir '$TMPD'; echo `$REL"
if ($LASTEXITCODE -ne 0) { throw "выкладка завершилась с кодом $LASTEXITCODE — проверьте current вручную" }

# 5. Удаление локального временного архива
Remove-Item -Force dist.tar.gz
```

**Bash / macOS / Linux:**
```bash
# 1. Упаковка папки dist
tar -czf dist.tar.gz -C dist .

# 2. Временный каталог на сервере: mktemp с фиксированным префиксом и umask 077
#    (предсказуемый /tmp/dist.tar.gz подменяют симлинком, пока он ждёт sudo
#    tar — #120). STDOUT SSH уходит в следующие команды, включая очистку,
#    поэтому проверяем код возврата и ровно одну строку фиксированного формата:
#    лишняя строка при входе или ошибка mktemp не разобьют пути (#120)
TMPD=$(ssh -p <PORT> <USER>@<SERVER_IP> 'umask 077; mktemp -d /tmp/gt-deploy.XXXXXX') \
  || { echo "ssh с mktemp не удался — раскладки нет" >&2; exit 1; }
[[ "$TMPD" =~ ^/tmp/gt-deploy\.[A-Za-z0-9]{6}$ ]] \
  || { echo "непредвиденный ответ ssh: '$TMPD'" >&2; exit 1; }

# 3. Копирование архива в этот каталог: без успешного scp распаковывать нечего
scp -P <PORT> dist.tar.gz <USER>@<SERVER_IP>:"$TMPD/dist.tar.gz" \
  || { echo "scp не удался — распаковка не начата" >&2; exit 1; }

# 4. Распаковка в новый выпуск; переключение симлинка под flock CI и с -T (#120).
#    Очистка — конкретный архив и rmdir освободившегося каталога вместо rm -rf
#    по пути из SSH (#120)
ssh -p <PORT> <USER>@<SERVER_IP> 'set -e
  REL=<WEBROOT>/releases/$(date +%Y%m%d-%H%M%S)
  sudo mkdir -p "$REL"
  sudo tar -xzf "'"$TMPD"'/dist.tar.gz" -C "$REL"
  sudo chown -R root:root <WEBROOT>
  sudo flock -w 15 <WEBROOT> ln -sfnT "$REL" <WEBROOT>/current
  rm -f "'"$TMPD"'/dist.tar.gz"
  rmdir "'"$TMPD"'"
  echo "выложено: $REL"' \
  || { echo "выкладка завершилась ошибкой — проверьте current вручную" >&2; exit 1; }

# 5. Очистка локального архива
rm -f dist.tar.gz
```

Перезагружать веб-сервер не нужно: он открывает файлы через симлинк на каждый
запрос и подхватывает новый выпуск сразу.

### Откат на предыдущий выпуск

```bash
# Список выпусков, свежие сверху. Сортировка по имени, а не по времени файла:
# имя каталога и есть отметка времени выкладки, а mtime сбивается при любом
# копировании и правке внутри выпуска.
ssh -p <PORT> <USER>@<SERVER_IP> 'ls -1 <WEBROOT>/releases | sort -r | head -5'
ssh -p <PORT> <USER>@<SERVER_IP> 'sudo flock -w 15 <WEBROOT> ln -sfnT <WEBROOT>/releases/<ВЫПУСК> <WEBROOT>/current'
```

### Уборка старых выпусков

Каждый выпуск занимает около 0.5 МБ, но копить их бесконечно незачем — оставляем
пять последних. Выпуск, на который смотрит `current`, исключается явно: после
отката он может оказаться и не в пятёрке свежих, а удалить работающий сайт из-под
себя — худшее, что может сделать команда уборки.

```bash
# Блокировку <WEBROOT> держим от чтения current до конца уборки: без неё
# параллельный откат может переключить current на выпуск за пределами пятёрки
# как раз между чтением и удалением — grep -Fvx исключит уже прежнее имя, и
# новый активный каталог попадёт под rm (#120). Команды уходят на сервер через
# stdin (bash -s) и выполняются root'ом под flock — кавычки локальной и
# удалённой оболочки не переплетаются.
ssh -p <PORT> <USER>@<SERVER_IP> 'sudo flock -w 15 <WEBROOT> bash -s' <<'EOF'
set -e
# нет читаемого current — прерываем: без CUR уборка осталась бы без
# исключения и снесла бы работающий выпуск
CUR=$(readlink <WEBROOT>/current) \
  || { echo "не удалось прочитать current — уборка прервана" >&2; exit 1; }
CUR=$(basename "$CUR")
cd <WEBROOT>/releases
# -F — точное сравнение строк: без него символы имени текущего выпуска
# трактуются как regex и уборка может пощадить/снести не то (#120)
ls -1 | sort -r | tail -n +6 | grep -Fvx "$CUR" | xargs -r rm -rf
ls -1 | sort -r
EOF
```

### Проверка после доставки

```bash
# Главная и текущий бандл отвечают 200, шрифты на месте
curl -s -o /dev/null -w "%{http_code}\n" https://<DOMAIN>/
curl -s https://<DOMAIN>/ | grep -o 'assets/index-[^"]*'
curl -s -o /dev/null -w "%{http_code}\n" https://<DOMAIN>/fonts/manrope-cyrillic.woff2
```

Хэш в `assets/index-*.js` должен совпадать с локальным `dist/assets/`. Если браузер
показывает старую версию — это Service Worker: навигацию он отдаёт из сети
с таймаутом 3 с, поэтому обновляется при первой же успешной загрузке, достаточно
обновить страницу.

### Вариант B. Через rsync (для Linux / macOS)
```bash
REL=<WEBROOT>/releases/$(date +%Y%m%d-%H%M%S)
# Переключение — только при успешном rsync: при обрыве копирования каталог
# уже может существовать, и отдельная ssh-команда успешно повесила бы current
# на неполный выпуск (#120). При ненулевом коде rsync до ssh дело не доходит,
# current остаётся на прежнем выпуске.
rsync -avz --rsync-path="sudo rsync" -e "ssh -p <PORT>" dist/ <USER>@<SERVER_IP>:"$REL/" \
  && ssh -p <PORT> <USER>@<SERVER_IP> "sudo flock -w 15 <WEBROOT> ln -sfnT $REL <WEBROOT>/current" \
  && echo "выложено: $REL" \
  || { echo "выкладка не состоялась — current не изменён" >&2; exit 1; }
```

`--rsync-path="sudo rsync"` — по той же причине, что и `sudo` в варианте A: каталоги
принадлежат `root`. Если у пользователя нет `sudo` без пароля, вариант A с
предварительным `ssh` предпочтительнее.

Обратите внимание: выкладка **не** идёт прямо в `current` с `--delete`. Так сайт
несколько секунд отдавал бы полуобновлённое содержимое — ровно то, ради чего
и заведён симлинк.

---

## 🤖 Автоматическая выкладка (GitHub Actions)

Каждый пуш в `main` после зелёных проверок выкладывается сам — задача `deploy`
в [.github/workflows/ci.yml](.github/workflows/ci.yml). На сервер уезжает ровно
та сборка, которую прогнали E2E-тесты, а не собранная заново. Ручная процедура
из шага 2 остаётся запасным путём и способом отката.

Приложение открывается по двум адресам — https://guitar-tuner.miskevich.ru и
https://ic-albatross.com. Оба отдают один и тот же каталог на одном сервере,
поэтому выкладка одна, а проверяются после неё оба адреса (список — переменная
`SITES` в задаче `deploy`).

Индексирование принадлежит каноническому домену guitar-tuner.miskevich.ru:
в `index.html` стоит `<link rel="canonical">` на него, а директива `Sitemap:`
в `robots.txt` — абсолютная. Копия `sitemap.xml`, отдаваемая с `ic-albatross.com`,
по протоколу Sitemaps 0.9 поисковиками игнорируется (`<loc>` другого хоста) —
так и задумано, второй адрес существует для зеркала, а не для поиска.

Секреты сервера лежат в **окружении GitHub** `production`; выкладка в него
разрешена только из ветки `main`. Пока секреты не заданы, задача завершается
предупреждением «Выкладка пропущена», а не ошибкой.

### Что делает задача

1. Скачивает сборку, проверенную задачей `check`.
2. Загружает архив по SSH. [Серверный скрипт](scripts/deploy/remote-release.sh)
   проверяет контрольную сумму, распаковывает выпуск в отдельный каталог и
   запоминает, куда указывала ссылка `current` перед переключением. Уборка сохраняет
   пять свежих выпусков, текущий и предыдущий, даже если был ручной откат.
3. [Проверяет оба домена](scripts/deploy/verify-release.sh). На каждом из них
   главная должна ссылаться на ожидаемый бандл, а его файл и шрифт должны
   загружаться без подстановки HTML. На домен даётся до пяти попыток.
4. Если хотя бы один домен не прошёл проверку, [скрипт отката](scripts/deploy/remote-rollback.sh)
   возвращает общий `current` на прежний выпуск. Раннер повторно проверяет оба
   адреса по `index.html` восстановленного выпуска. Повторная ошибка видна в
   сводке и не запускает ещё один откат.

**После отката задача остаётся красной.** В сводке прогона видны результаты
проверок до и после возврата. Если прежнего выпуска нет, он недоступен или
`current` уже переключили на другую версию, скрипт оставляет ссылку как есть.
При обрыве SSH или остановке раннера проверьте `current` и оба сайта вручную.

Для переключения скрипты используют `flock` на каталоге проекта и утилиты GNU.
При ручном откате используйте ту же блокировку (см. команду выше).

### Секреты окружения

Задаются в окружении `production`: *Settings → Environments → production →
Environment secrets*.

| Секрет | Значение |
|---|---|
| `DEPLOY_HOST` | адрес сервера |
| `DEPLOY_PORT` | порт SSH; можно не задавать, по умолчанию 22 |
| `DEPLOY_USER` | пользователь SSH |
| `DEPLOY_PATH` | каталог проекта на сервере (`<WEBROOT>`), абсолютный путь |
| `DEPLOY_SSH_KEY` | приватный ключ целиком, включая строки `-----BEGIN…` и `-----END…` |
| `DEPLOY_KNOWN_HOSTS` | публичный ключ сервера в формате `known_hosts` |

Из командной строки значения вводятся так, чтобы они не попали в историю команд:

```bash
gh secret set DEPLOY_HOST --env production        # спросит значение
gh secret set DEPLOY_SSH_KEY --env production < ~/.ssh/guitar_tuner_deploy
```

### Подготовка сервера

**1. Отдельный ключ для выкладки.** Не используйте личный ключ: секрет
в GitHub должен открывать доступ только к выкладке сайта.

```bash
ssh-keygen -t ed25519 -N "" -C "github-actions-deploy" -f ~/.ssh/guitar_tuner_deploy
```

Содержимое `guitar_tuner_deploy.pub` добавьте в `~/.ssh/authorized_keys`
пользователя выкладки на сервере, приватную часть — в секрет `DEPLOY_SSH_KEY`.

**2. Ключ сервера.** Раннер не принимает ключ хоста вслепую, а сверяет его
с секретом:

```bash
ssh-keyscan -p <PORT> <SERVER_IP>
```

Вывод целиком — в секрет `DEPLOY_KNOWN_HOSTS`. Сверьте отпечаток с тем, что
показывает сам сервер (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`).
Если порт не 22, строки начинаются с `[адрес]:порт` — так и должно быть.

**3. Права на каталог проекта.** Скрипт сам выбирает один из двух режимов:

* *Каталог принадлежит пользователю выкладки* (рекомендуется) — `sudo` не
  используется вовсе. Достаточно один раз выполнить
  `sudo chown -R <USER>: <WEBROOT>`; веб-серверу нужно только чтение.
* *Каталог принадлежит root*, как при ручной выкладке, — команды идут через
  `sudo -n`, поэтому пользователю нужен `sudo` без пароля. Это фактически
  полные права на сервере, выданные ключу из GitHub; первый вариант безопаснее.

**4. Веб-сервер.** У каждого адреса свой блок в конфигурации Caddy, но корень
у всех один — `<WEBROOT>/current` (см. шаг 3). Новый адрес добавляется блоком
с тем же корнем и строкой в `SITES`; повторная выкладка для него не нужна.

### QR-код доната

`public/qrCode.png` в репозитории не хранится (см. `.gitignore`), поэтому
в сборке на раннере его нет, и карточка доната показывает запасной значок.
Чтобы QR-код попадал в автоматическую сборку, положите его в секрет
**репозитория** (не окружения — сборка идёт в задаче `check`):

```bash
base64 -w0 public/qrCode.png | gh secret set DONATE_QR_PNG_BASE64
```

### Запуск вручную и откат

* Повторить выкладку текущего `main`: *Actions → CI → Run workflow*.
* Ручной откат — как при ручной выкладке (см. «Откат на предыдущий выпуск» выше):
  переставить `current` на нужный каталог из `releases/`. Следующий пуш
  в `main` снова выложит свежую сборку, поэтому вслед за откатом нужен
  исправляющий коммит или `git revert`.

---

## 🌐 Шаг 3. Конфигурация веб-сервера

### 1. Настройка Caddy (рекомендуется)
Caddy автоматически получает бесплатные Let's Encrypt SSL-сертификаты и идеально подходит для SPA.

Откройте конфигурацию `/etc/caddy/Caddyfile`:
```caddyfile
your-domain.com {
    # Корень — симлинк на текущий выпуск, а не сам каталог выпуска:
    # его перестановка атомарна (см. Шаг 2).
    root * <WEBROOT>/current

    # Два handle-блока вместо одного file_server с try_files. Caddy применяет
    # try_files раньше любого «respond» и любой проверки «не файла»: к моменту
    # respond матчер уже видит переписанный путь /index.html, и отсутствующий
    # /assets/* получал index.html со статусом 200 — страница попадала в
    # прекэш service worker вместо скриптов: белый экран и потерянный офлайн
    # (#119). Поэтому пути сборки идут прямо в file_server (несуществующий
    # файл — честный 404), а fallback на index.html получает только остальной
    # трафик. try_files матчеры не принимает, поэтому разделение — handle'ами.
    @build path /assets/* /fonts/*
    handle @build {
        file_server
    }

    handle {
        try_files {path} /index.html
        file_server
    }

    # Бандлы содержат хэш содержимого в имени: другое содержимое — другое имя,
    # поэтому их можно кэшировать навсегда. Условие `file` нужно, чтобы длинный
    # Cache-Control не получали 404-ответы.
    @assets {
        path /assets/*
        file
    }
    header @assets Cache-Control "public, max-age=31536000, immutable"

    # Шрифты лежат под постоянными именами, поэтому без immutable: месяц кэша
    # даёт весь выигрыш, но позволяет заменить файл, не меняя ссылку.
    @fonts {
        path /fonts/*
        file
    }
    header @fonts Cache-Control "public, max-age=2592000"

    # Страница, service worker и манифест обязаны проверяться при каждом заходе:
    # имена у них постоянные, и закэшированные они закрепят старую сборку.
    @nocache path / /index.html /sw.js /manifest.json
    header @nocache Cache-Control "no-cache"

    # Сжатие: zstd на уровне better обгоняет gzip примерно на 2.5%, на уровне по
    # умолчанию — наоборот, проигрывает ему. gzip остаётся запасным для браузеров
    # без поддержки zstd. Шрифты woff2 сжаты внутри — их сжимать незачем.
    @compressible path /assets/* / /index.html /sw.js /manifest.json *.svg
    encode @compressible {
        zstd better
        gzip
    }

    # Заголовки безопасности и разрешений микрофона
    header {
        Permissions-Policy "microphone=(self)"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "strict-origin-when-cross-origin"
    }
}
```

Эффект сжатия на текущей сборке: бандл **320 КБ → 97 КБ**, стили 9.4 → 3.1 КБ.

Перечитайте конфигурацию (без простоя):
```bash
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
```

> Если этот же блок Caddy обслуживает что-то помимо статики (прокси, API), не
> переписывайте его целиком и не вешайте `encode` без матчера пути: обработчик
> сжатия встанет и на пути остального трафика. Матчер `@compressible` выше
> ограничивает сжатие файлами сайта.

### 2. Настройка Nginx
Если на сервере используется Nginx, создайте два файла: общий snippet
безопасных заголовков `/etc/nginx/snippets/security-headers.conf` и конфигурацию
сайта `/etc/nginx/sites-available/guitar-tuner`.

Snippet — не украшение, а следствие правила наследования Nginx: стоит появиться
хотя бы одному `add_header` внутри `location`, как ни один `add_header` из блока
`server` туда не наследуется (#120). Поэтому snippet подключён и в `server`, и в
каждый `location` со своим `Cache-Control`:

```nginx
# /etc/nginx/snippets/security-headers.conf
# always — чтобы заголовки доезжали не только до ответов 200,
# но и до 404 и редиректов.
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "DENY" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Strict-Transport-Security "max-age=31536000" always;
# Разрешение на микрофон в PWA: без него автономный запуск приложения
# получает отказ при включении тюнера.
add_header Permissions-Policy "microphone=(self)" always;
# Хэш 'sha256-...' — inline-скрипт выбора темы в index.html (до бандла).
# Браузер считает хэш по тексту после нормализации переносов до LF, а файл
# в репозитории — с CRLF: хэш от CRLF-текста Chromium блокирует (#120).
# Если скрипт изменится, пересчитайте хэш по LF-тексту, сохраняя начальные
# и конечные пробелы и переводы строк (theme.js — текст между <script> и
# </script> этого скрипта целиком):
#   perl -0pe 's/\r\n?/\n/g' theme.js | openssl dgst -sha256 -binary | openssl base64 -A
# style-src 'unsafe-inline' — инлайновые стили React; img-src data: — SVG-favicon.
add_header Content-Security-Policy "default-src 'self'; script-src 'self' 'sha256-65NBNJWaMsd9q2ifd6OE6JIcG5Pl++15QdP+QspGBXM='; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'" always;
```

Конфигурация сайта в `/etc/nginx/sites-available/guitar-tuner`:
```nginx
server {
    listen 80;
    listen [::]:80;
    server_name your-domain.com;

    # Редирект на HTTPS на канонический адрес из server_name: $host берётся
    # из заголовка Host запроса, и ссылка на чужой DNS уведёт жертву редиректа
    # на домен атакующего (#120).
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name your-domain.com;

    ssl_certificate /etc/letsencrypt/live/your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/your-domain.com/privkey.pem;

    # Симлинк на текущий выпуск (см. Шаг 2). Nginx кэширует открытые
    # дескрипторы, поэтому после перестановки симлинка полезен reload.
    root <WEBROOT>/current;
    index index.html;

    include /etc/nginx/snippets/security-headers.conf;

    # Точные совпадения приоритетнее любых regex-правил: /sw.js и /manifest.json
    # больше не попадают в годовое кэширование для *.js и перепроверяются при
    # каждом запросе (#120).
    location = /sw.js {
        add_header Cache-Control "no-store, no-cache, must-revalidate" always;
        include /etc/nginx/snippets/security-headers.conf;
    }

    location = /manifest.json {
        add_header Cache-Control "no-store, no-cache, must-revalidate" always;
        include /etc/nginx/snippets/security-headers.conf;
    }

    # Вход SPA всегда свежий: на свежести index.html завязана стратегия
    # service worker для навигации (сеть с таймаутом 3 с).
    location = /index.html {
        add_header Cache-Control "no-store, no-cache, must-revalidate" always;
        include /etc/nginx/snippets/security-headers.conf;
    }

    # Отсутствующие ассеты и шрифты — 404, а не index.html из SPA-заглушки:
    # страница со статусом 200 вместо скрипта отравляет прекэш service worker
    # в окне выкладки (#119). try_files =404 не даёт fallback'у сработать здесь.
    # Имена в /assets/ содержат хэш содержимого — их можно кэшировать на год,
    # а immutable подсказывает браузеру не запрашивать файл даже по ETag.
    # Без always: заголовок нужен только успешным ответам. С always nginx
    # приклеивал годовое кэширование и к 404 (#120 на Nginx 1.31.11), и
    # застрявшая в кэше/промежуточном прокси ошибка переживала повторную
    # публикацию файла с тем же именем.
    location ^~ /assets/ {
        try_files $uri =404;
        add_header Cache-Control "public, max-age=31536000, immutable";
        include /etc/nginx/snippets/security-headers.conf;
    }

    # Шрифты и нехэшированные файлы (иконки, QR-код) меняются вместе с
    # выпуском — месяц, а не год: застрявшая в кэше на год старая иконка
    # после редизайна неприятна (#120). Без always — по той же причине,
    # что и /assets/ выше.
    location ^~ /fonts/ {
        try_files $uri =404;
        add_header Cache-Control "public, max-age=2592000";
        include /etc/nginx/snippets/security-headers.conf;
    }

    location ~* \.(js|css|png|jpg|jpeg|gif|ico|svg|woff2)$ {
        add_header Cache-Control "public, max-age=2592000";
        include /etc/nginx/snippets/security-headers.conf;
    }

    # Поддержка SPA-роутинга: внутренний редирект на /index.html попадает
    # в точный location выше, поэтому страница получает и no-store, и полный
    # набор безопасных заголовков (#120).
    location / {
        try_files $uri $uri/ /index.html;
    }
}
```
Активируйте сайт и проверьте конфигурацию:
```bash
sudo mkdir -p /etc/nginx/snippets   # если snippet кладёте здесь впервые
sudo ln -s /etc/nginx/sites-available/guitar-tuner /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

---

## 🔒 Шаг 4. Важные нюансы Web Audio и микрофона

1. **Обязательность HTTPS / Secure Context**:
   Браузеры (Chrome, Safari, Firefox) блокируют вызовы `navigator.mediaDevices.getUserMedia()` на незащищенных соединениях (`http://`), за исключением `localhost`. Для работы микрофона на сервере **обязательно наличие валидного SSL-сертификата (HTTPS)**.
2. **PWA и Service Worker обновления**:
   Навигация обслуживается сетью с таймаутом 3 с и отдачей кэша при отказе, файлы сборки — cache-first с кэшем, именованным по хэшу сборки. При деплое новой сборки пользователи получают обновленный контент сразу при перезагрузке страницы.
3. **Безопасность конфигураций**:
   Никогда не коммитьте IP-адреса серверов, приватные ключи или персональные токены в репозиторий. Конфигурации окружения хранятся локально в `.env.local`.
