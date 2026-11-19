import { fetch, ProxyAgent } from 'undici'

export const STEALTH_JS = `(() => {
  try {
    // 1. 原生伪造 toString，防止检测 eval / hook
    const nativeToString = Function.prototype.toString;
    const customToStringMap = new Map();
    function setNativeString(fn, str) {
      customToStringMap.set(fn, str);
    }
    Function.prototype.toString = function() {
      if (customToStringMap.has(this)) {
        return customToStringMap.get(this);
      }
      return nativeToString.apply(this, arguments);
    };
    setNativeString(Function.prototype.toString, 'function toString() { [native code] }');

    // 2. 深度抹除 navigator.webdriver 并保持原生形态
    try {
      delete Object.getPrototypeOf(navigator).webdriver;
    } catch (e) {}
    const webdriverGetter = () => undefined;
    setNativeString(webdriverGetter, 'function get webdriver() { [native code] }');
    Object.defineProperty(navigator, 'webdriver', {
      get: webdriverGetter,
      set: () => {},
      enumerable: true,
      configurable: true
    });

    // 3. WebGL 指纹伪装：防止 SwiftShader / Mesa 判定为机器人无头机
    const getParameterOrig = WebGLRenderingContext.prototype.getParameter;
    const fakeWebglParams = function(param) {
      // UNMASKED_VENDOR_WEBGL
      if (param === 0x9245) return 'Google Inc. (Apple)';
      // UNMASKED_RENDERER_WEBGL
      if (param === 0x9246) return 'ANGLE (Apple, Apple M2 Pro, OpenGL 4.1)';
      return getParameterOrig.call(this, param);
    };
    setNativeString(fakeWebglParams, 'function getParameter() { [native code] }');
    WebGLRenderingContext.prototype.getParameter = fakeWebglParams;
    if (typeof WebGL2RenderingContext !== 'undefined') {
      WebGL2RenderingContext.prototype.getParameter = fakeWebglParams;
    }

    // 4. 真实 Chrome window.chrome 补全
    window.chrome = {
      app: {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' }
      },
      runtime: {
        OnInstalledReason: { CHROME_UPDATE: 'chrome_update', INSTALL: 'install', SHARED_MODULE_UPDATE: 'shared_module_update', UPDATE: 'update' },
        OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
        PlatformArch: { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
        PlatformNaclArch: { ARM: 'arm', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
        PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
        RequestUpdateCheckStatus: { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' }
      },
      loadTimes: function() {
        return {
          requestTime: Date.now() / 1000 - 0.5,
          startLoadTime: Date.now() / 1000 - 0.5,
          commitLoadTime: Date.now() / 1000 - 0.3,
          finishDocumentLoadTime: Date.now() / 1000 - 0.1,
          firstPaintTime: Date.now() / 1000 - 0.1,
          finishLoadTime: Date.now() / 1000,
          wasFetchedViaSpdy: true,
          wasNpnNegotiated: true,
          npnNegotiatedProtocol: 'h2',
          connectionInfo: 'h2'
        };
      },
      csi: function() {
        return {
          startE: Date.now() - 500,
          onloadT: Date.now() - 100,
          pageT: 400,
          tran: 15
        };
      }
    };

    // 5. 无头 Chrome 的 navigator.connection 固定报 3g / rtt 100 / downlink 1.45，
    //    阿里云埋点原样采集 net_type 和 downlink，这是无头环境最明显的破绽
    if (navigator.connection) {
      const conn = {
        effectiveType: '4g',
        rtt: 50,
        downlink: 10,
        saveData: false,
        type: 'wifi',
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => true
      };
      setNativeString(conn.addEventListener, 'function addEventListener() { [native code] }');
      Object.defineProperty(navigator, 'connection', { get: () => conn, enumerable: true, configurable: true });
    }

    // 6. 模拟真实 Chrome 插件列表。真实浏览器里 navigator.plugins 是 PluginArray，
    //    普通数组会被 typeof 和 instanceof 一眼看出来，所以挂上原型
    const pluginData = [
      { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'Microsoft Edge PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
      { name: 'WebKit built-in PDF', filename: 'internal-pdf-viewer', description: 'Portable Document Format' }
    ];
    pluginData.__proto__ = PluginArray.prototype;
    Object.defineProperty(pluginData, 'length', { value: pluginData.length });
    pluginData.item = (i) => pluginData[i] || null;
    pluginData.namedItem = (n) => pluginData.find((p) => p.name === n) || null;
    pluginData.refresh = () => {};
    Object.defineProperty(navigator, 'plugins', {
      get: () => pluginData,
      enumerable: true
    });

    // 6. 覆盖权限查询：通知返回 default
    if (window.navigator.permissions && window.navigator.permissions.query) {
      const originalQuery = window.navigator.permissions.query;
      window.navigator.permissions.query = (parameters) => (
        parameters && parameters.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission || 'default' })
          : originalQuery(parameters)
      );
    }

    // 7. 抹去 Playwright / 自动化全局变量痕迹
    delete (window as any).__playwright;
    delete (window as any).__pw_manual;
    delete (window as any).__PW_inspect;

    // 8. 硬件并发与内存设置
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
  } catch (e) {
    // 忽略异常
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
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36'
]

export function getRandomUserAgent(): string {
  const idx = Math.floor(Math.random() * COMMON_USER_AGENTS.length)
  return COMMON_USER_AGENTS[idx]
}

/**
 * 干净规范的浏览器启动参数：绝不加入 --disable-gpu / --disable-web-security 等被指纹探针立毙的参数
 */
export const CHROMIUM_LAUNCH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--no-default-browser-check',
  '--no-first-run',
  '--password-store=basic',
  '--use-mock-keychain',
  '--disable-infobars',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-default-apps',
  '--disable-extensions',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-sync'
]

export interface ProxyGeoInfo {
  timezoneId: string
  locale: string
  countryCode?: string
}

/**
 * 根据代理真实出口 IP 匹配一致的时区和语言。
 * 阿里云会把时区、语言和出口 IP 放在一起比对，靠代理用户名里的国家码猜测会对不上真实出口。
 */
export async function resolveProxyGeo(proxyUrl?: string): Promise<ProxyGeoInfo> {
  const hostTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  const fallback: ProxyGeoInfo = { timezoneId: hostTimezone, locale: 'zh-CN' }

  const url = proxyUrl?.trim()
  if (!url) return fallback

  try {
    const dispatcher = new ProxyAgent(url)
    const res = await fetch('http://ip-api.com/json?fields=status,countryCode,timezone', {
      dispatcher,
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) return fallback

    const data = (await res.json()) as { status?: string; countryCode?: string; timezone?: string }
    if (data.status !== 'success' || !data.timezone || !data.countryCode) return fallback

    return {
      timezoneId: data.timezone,
      locale: data.countryCode === 'CN' ? 'zh-CN' : `en-${data.countryCode}`,
      countryCode: data.countryCode
    }
  } catch {
    return fallback
  }
}
