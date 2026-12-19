# Внесение вклада

Спасибо за интерес к тюнеру! Ниже — как запустить проект и по каким правилам живут ишью и PR.

## Запуск локально

Нужен Node.js 22 (как в CI) и npm.

```bash
npm ci
npm run dev
```

## Проверки перед PR

```bash
npm run lint          # oxlint
npm run typecheck     # tsc --noEmit
npm test              # юнит-тесты (Vitest)
npm run test:coverage # то же, что в CI, с покрытием
```

E2E-тесты (Playwright) идут против собранного превью:

```bash
npm run preview:e2e   # сборка + vite preview (в отдельной терминале)
npm run test:e2e      # в другом терминале, пока превью запущено
```

## Ветки и PR

- Ветки — от `main`: `feat/issue-<N>-<slug>` для нового, `fix/issue-<N>-<slug>` для исправлений, `chore/...` для служебных изменений.
- PR — в `main`, в описании свяжите его с задачей: `Closes #<N>`.
- CI прогоняет линт, тесты с покрытием и E2E на Node 22 — проверки должны быть зелёными.

## Метки ишью

У каждого ишью — цветной набор, по одной метке из каждой семьи:

- `type:` ✨ feature · 🐛 bug · 📚 docs · 🔒 security · 🔧 chore · 🗺️ epic
- `priority:` low · medium · 🔥 high
- `size:` S (до нескольких часов) · M (сфокусированный день-два) · L (многошаговая задача)
- `area:` tuner · audio · practice · ui · pwa-deploy

`size:` и `area:` добавляют мейнтейнеры при триаже; автору достаточно `type:` и `priority:` — шаблоны ишью подставляют их сами.
