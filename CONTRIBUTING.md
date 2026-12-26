# Вклад в проект

## Локальный запуск

Установите Node.js 22 и npm. Эту версию Node.js использует CI.

```bash
npm ci
npm run dev
```

## Проверки перед PR

```bash
npm run lint          # oxlint && knip --include exports,types
npm run typecheck     # tsc --noEmit для tsconfig.app.json, tsconfig.node.json и tsconfig.test.json
npm test              # модульные тесты Vitest
npm run test:coverage # те же тесты с покрытием, как в CI
npm run build         # сборка приложения
```

Перед первым запуском браузерных тестов установите браузеры Playwright.

```bash
npx playwright install chromium firefox webkit
```

На Linux для установки системных библиотек вместе с браузерами используйте
`npx playwright install --with-deps chromium firefox webkit`.

Запустите тесты одной командой. Playwright сам соберёт приложение и запустит
сервер предпросмотра по адресу из `playwright.config.ts`.

```bash
npm run test:e2e
```

Выбор браузера, порта и отдельных сценариев описан в [руководстве по E2E](tests/e2e/README.md).

## Ветки и PR

Создавайте ветку от `main`. В имени ветки укажите номер задачи и краткое описание.

- Для исправлений подойдут `fix/<N>-<slug>` и `fix/issue-<N>-<slug>`.
- Для новых возможностей используйте `feat/<N>-<slug>` или `feat/issue-<N>-<slug>`.
- Для служебных изменений используйте `chore/...`.

Открывайте PR в `main`. Добавьте в описание `Closes #<N>`, чтобы GitHub закрыл задачу после слияния.
Перед слиянием дождитесь успешного завершения CI.

## Метки ишью

Для классификации задачи выбирайте по одной метке из каждой группы.

- `type:` ✨ feature · 🐛 bug · 📚 docs · 🔒 security · 🔧 chore · 🗺️ epic
- `priority:` low · medium · 🔥 high
- `size:` S (до нескольких часов) · M (сфокусированный день-два) · L (многошаговая задача)
- `area:` tuner · audio · practice · ui · pwa-deploy

Шаблоны подставляют `type:` и `priority:`. При разборе задач сопровождающие добавляют `size:` и `area:`.

Для задач по доступности интерфейса есть дополнительная метка `accessibility`.
Метка `источник: <модель>` указывает на происхождение задачи или PR.
