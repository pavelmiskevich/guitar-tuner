import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Инфраструктурные конфиги репозитория (#136). Часть из них не исполняется
 * юнит-кодом (CI, линтер, PWA-манифест, HTML оболочки) — единственный способ
 * не давать им устареть — проверки прямо здесь.
 */
const repoFile = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

describe('линтер и git игнорируют agent-worktrees (#136)', () => {
  it('oxlint не сканирует .claude/', () => {
    const cfg = JSON.parse(repoFile('.oxlintrc.json'));
    expect(cfg.ignorePatterns ?? []).toContain('.claude/**');
  });

  it('.gitignore не пускает .claude/ в индекс', () => {
    const lines = repoFile('.gitignore').split(/\r?\n/).map(l => l.trim());
    expect(lines).toContain('.claude/');
  });
});

describe('typecheck покрывает все tsconfig (#136)', () => {
  it('скрипт проверяет app и node, а не только test', () => {
    const pkg = JSON.parse(repoFile('package.json'));
    expect(pkg.scripts.typecheck).toContain('tsconfig.app.json');
    expect(pkg.scripts.typecheck).toContain('tsconfig.node.json');
    expect(pkg.scripts.typecheck).toContain('tsconfig.test.json');
  });
});

describe('CI собирает продакшен один раз (#136)', () => {
  it('в e2e-джобе нет отдельного npm run build — его делает preview:e2e', () => {
    const ci = repoFile('.github/workflows/ci.yml');
    expect(ci).not.toMatch(/^\s*run:\s*npm run build\s*$/m);
    // Сборка по-прежнему происходит: webServer плейрайта поднимает preview:e2e.
    expect(repoFile('package.json').includes('"preview:e2e": "npm run build && vite preview')).toBe(true);
  });
});

describe('SEO и PWA-оболочка (#136)', () => {
  it('index.html задаёт canonical канонического домена', () => {
    const html = repoFile('index.html');
    expect(html).toMatch(
      /<link rel="canonical" href="https:\/\/guitar-tuner\.miskevich\.ru\/"\s*\/?>/
    );
  });

  it('index.html обещает iOS иконку и грузит шрифты относительными путями', () => {
    const html = repoFile('index.html');
    expect(html).toMatch(/<link rel="apple-touch-icon" href="\.\/icon-192\.png"\s*\/?>/);
    // Корнеабсолютные /fonts/... ломают раздачу из подкаталога.
    expect(html).not.toMatch(/href="\/fonts\//);
    expect(html).toMatch(/href="\.\/fonts\//);
  });

  it('манифест не запирает ориентацию — гриф смотрят и в ландшафте', () => {
    const manifest = JSON.parse(repoFile('public/manifest.json'));
    expect(manifest.orientation).toBe('any');
  });

  it('QR-код пожертвования загружается относительным путём', () => {
    const card = repoFile('src/features/donate/DonateCard.tsx');
    expect(card).toContain('./qrCode.png');
    expect(card).not.toMatch(/src="\/qrCode\.png"/);
  });
});

describe('актуальность README (#136)', () => {
  it('бейдж Vite совпадает с зависимостью package.json', () => {
    const readme = repoFile('README.md');
    const pkg = JSON.parse(repoFile('package.json'));
    const minor = (pkg.devDependencies.vite as string).replace('^', '').split('.').slice(0, 2).join('.');
    expect(readme).not.toMatch(/Vite-8\.3/);
    expect(readme).toContain(`Vite-${minor}`);
  });

  it('README не называет стратегию SW Network-First без оговорок', () => {
    // Навигация — сеть с таймаутом 3 с и отдачей кэша, файлы сборки — cache-first.
    expect(repoFile('README.md')).not.toMatch(/Network-First/i);
  });
});
