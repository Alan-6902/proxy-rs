export const STEALTH_JS = `(() => {
  try {
    // 抹除 navigator.webdriver
    Object.defineProperty(navigator, 'webdriver', {
      get: () => undefined
    });

    // 模拟插件列表
    Object.defineProperty(navigator, 'plugins', {
      get: () => [1, 2, 3, 4, 5]
    });

    // 语言偏好
    Object.defineProperty(navigator, 'languages', {
      get: () => ['en-US', 'en']
    });

    // 覆盖 chrome 属性
    window.chrome = {
      runtime: {},
      loadTimes: function() {},
      csi: function() {},
      app: {}
    };

    // 覆盖权限查询
    if (window.navigator.permissions && window.navigator.permissions.query) {
      const originalQuery = window.navigator.permissions.query;
      window.navigator.permissions.query = (parameters) => (
        parameters.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission })
          : originalQuery(parameters)
      );
    }

    // 抹去常见自动化标记
    delete (window as any).__playwright;
    delete (window as any).__pw_manual;
    delete (window as any).__PW_inspect;

    // 模拟硬件并发和内存
    Object.defineProperty(navigator, 'hardwareConcurrency', {
      get: () => 8
    });
    Object.defineProperty(navigator, 'deviceMemory', {
      get: () => 8
    });
  } catch (e) {
    // 忽略注入异常
  }
})();`

export const QODER_REDIRECT_JS = `(() => {
  try {
    const _origAssign = window.location.assign.bind(window.location);
    const _origReplace = window.location.replace.bind(window.location);
    window.location.assign = function(url) {
      if (typeof url === 'string' && url.startsWith('qoder://')) {
        (window as any).__qoder_redirect_url = url;
        return;
      }
      return _origAssign(url);
    };
    window.location.replace = function(url) {
      if (typeof url === 'string' && url.startsWith('qoder://')) {
        (window as any).__qoder_redirect_url = url;
        return;
      }
      return _origReplace(url);
    };
    const _origOpen = window.open;
    window.open = function(url) {
      if (typeof url === 'string' && url.startsWith('qoder://')) {
        (window as any).__qoder_redirect_url = url;
        return null;
      }
      return _origOpen.apply(this, arguments as any);
    };
  } catch (e) {
    // 忽略注入异常
  }
})();`

export const COMMON_USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
]

export function getRandomUserAgent(): string {
  const idx = Math.floor(Math.random() * COMMON_USER_AGENTS.length)
  return COMMON_USER_AGENTS[idx]
}

export const CHROMIUM_LAUNCH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--disable-features=IsolateOrigins,site-per-process',
  '--disable-site-isolation-trials',
  '--disable-web-security',
  '--disable-features=BlockInsecurePrivateNetworkRequests',
  '--disable-features=OutOfBlinkCors',
  '--disable-gpu',
  '--disable-dev-shm-usage',
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--disable-accelerated-2d-canvas',
  '--disable-features=PasswordImport',
  '--disable-features=TranslateUI',
  '--disable-ipc-flooding-protection',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-background-timer-throttling',
  '--disable-client-side-phishing-detection',
  '--disable-default-apps',
  '--disable-extensions'
]
