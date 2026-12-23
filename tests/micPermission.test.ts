import { describe, it, expect } from 'vitest';
import { detectBrowser, getMicPermissionHelp } from '../src/domain/micPermission';

describe('Подсказки по доступу к микрофону', () => {
  const agents: Record<string, string> = {
    chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0',
    firefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0',
    safari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'
  };

  it('различает браузеры, включая маскирующиеся под Chrome', () => {
    // Edge и Chrome оба содержат "Chrome/", Safari — внутри строки Chrome тоже.
    // Порядок проверок в detectBrowser поэтому существенен.
    expect(detectBrowser(agents.chrome)).toBe('chrome');
    expect(detectBrowser(agents.edge)).toBe('edge');
    expect(detectBrowser(agents.firefox)).toBe('firefox');
    expect(detectBrowser(agents.safari)).toBe('safari');
  });

  it('даёт адрес настроек там, где он существует', () => {
    expect(getMicPermissionHelp('chrome').settingsUrl).toBe('chrome://settings/content/microphone');
    expect(getMicPermissionHelp('edge').settingsUrl).toBe('edge://settings/content/microphone');
    expect(getMicPermissionHelp('firefox').settingsUrl).toBe('about:preferences#privacy');
    // У Safari страницы настроек по адресу нет — обещать её нельзя.
    expect(getMicPermissionHelp('safari').settingsUrl).toBeNull();
  });

  it('всегда предлагает быстрый путь через адресную строку', () => {
    for (const kind of ['chrome', 'edge', 'firefox', 'safari', 'other'] as const) {
      const help = getMicPermissionHelp(kind);
      expect(help.quickStep.length, kind).toBeGreaterThan(20);
      expect(help.settingsPath.length, kind).toBeGreaterThan(10);
    }
  });
});

describe('мобильные браузеры (#135)', () => {
  const mobileAgents: Record<string, string> = {
    chromeIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.7339.111 Mobile/15E148 Safari/604.1',
    edgeAndroid: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36 EdgA/140.0.0.0',
    edgeIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/140.0.0.0 Version/17.0 Mobile/15E148 Safari/605.1.15',
    firefoxIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/140.0 Mobile/15E148 Safari/605.1.15'
  };

  it('различает мобильные браузеры и их десктопные двойники', () => {
    // CriOS и FxiOS содержат Safari/ в строке, EdgA — Chrome/: без отдельных
    // токенов они определялись как десктопные chrome/safari/chrome.
    expect(detectBrowser(mobileAgents.chromeIos)).toBe('chrome-ios');
    expect(detectBrowser(mobileAgents.edgeAndroid)).toBe('edge');
    expect(detectBrowser(mobileAgents.edgeIos)).toBe('edge-ios');
    expect(detectBrowser(mobileAgents.firefoxIos)).toBe('firefox-ios');
  });

  it('не обещает адрес настроек там, где iOS его не имеет', () => {
    // На iOS разрешения сайтов живут в системных настройках: несуществующий
    // chrome:// показывать нельзя, путь обязан вести в «Настройки» iOS.
    for (const kind of ['chrome-ios', 'edge-ios', 'firefox-ios'] as const) {
      const help = getMicPermissionHelp(kind);
      expect(help.settingsUrl, kind).toBeNull();
      expect(`${help.quickStep} ${help.settingsPath}`, kind).toMatch(/Настройки iOS|систем/);
      expect(help.quickStep.length, kind).toBeGreaterThan(20);
    }
  });
});
