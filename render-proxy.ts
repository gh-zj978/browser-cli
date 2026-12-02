import { Window } from "npm:happy-dom@20";

// ── 全域保底：頁面腳本的錯誤不要讓 proxy 掛掉 ─────────────────────
globalThis.addEventListener("unhandledrejection", (e) => {
  console.error("[非同步Promise報錯]:", e.reason);
  e.preventDefault();
});
globalThis.addEventListener("error", (e) => {
  console.error("[未捕捉錯誤]:", e.message);
  e.preventDefault();
});

const PORT = 5555;
const UA =
  "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36";
const FETCH_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 15_000;
const MAX_SESSIONS = 8;
const CLICKABLE = "button, [onclick], [role='button'], input[type='button']";

const sessions = new Map<string, Window>();

interface FetchInit {
  method?: string;
  body?: string;
}

// ── 小工具 ─────────────────────────────────────────────────────
function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function doFetch(url: string, init: FetchInit = {}): Promise<Response> {
  const headers: Record<string, string> = { "User-Agent": UA };
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  return fetch(url, {
    method: init.method ?? "GET",
    body: init.body,
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

function isPrivateHost(h: string): boolean {
  h = h.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true;
  if (h.includes(":")) return h === "::1" || /^(::ffff:|f[cd]|fe80)/.test(h);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(h)) return false;
  return /^(0|10|127)\./.test(h) || /^169\.254\./.test(h) || /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h); // 含 Tailscale
}

function guardPageRequest(win: any, u: URL) {
  if (u.hostname !== new URL(win.location.href).hostname && isPrivateHost(u.hostname)) {
    throw new TypeError("Failed to fetch");
  }
}

// 依 Content-Type / <meta charset> 解碼，Big5、GBK 網頁才不會亂碼
async function decodeBody(res: Response): Promise<string> {
  const buf = new Uint8Array(await res.arrayBuffer());
  let charset = /charset=["']?([\w-]+)/i.exec(
    res.headers.get("content-type") ?? "",
  )?.[1];
  if (!charset) {
    const head = new TextDecoder("latin1").decode(buf.slice(0, 2048));
    charset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset ?? "utf-8").decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

async function closeWin(win: Window) {
  try {
    await win.happyDOM.close();
  } catch {
    try {
      (win as any).close?.();
    } catch {}
  }
}

// 存入 session，舊視窗關掉，超過上限就淘汰最舊的
async function setSession(sid: string, win: Window) {
  const old = sessions.get(sid);
  sessions.delete(sid);
  sessions.set(sid, win);
  if (old && old !== win) await closeWin(old);
  while (sessions.size > MAX_SESSIONS) {
    const [k, w] = sessions.entries().next().value as [string, Window];
    sessions.delete(k);
    await closeWin(w);
  }
}

async function waitSettled(win: Window, timeoutMs = SETTLE_TIMEOUT_MS) {
  let timer: number | undefined;
  const deadline = Date.now() + timeoutMs;
  try {
    await Promise.race([
      (async () => {
        for (let i = 0; i < 10; i++) {
          await (win as any).happyDOM?.waitUntilComplete?.();
          if ((win as any).__waitNet) await (win as any).__waitNet();
          await new Promise((r) => setTimeout(r, 40));
          if (!((win as any).__hasPendingNet?.())) {
            await (win as any).happyDOM?.waitUntilComplete?.();
            break;
          }
          if (Date.now() > deadline) break;
        }
      })(),
      new Promise((r) => (timer = setTimeout(r, timeoutMs))),
    ]);
  } catch (e) {
    console.error("[頁面非同步中斷，強制輸出當前畫面]:", e);
  } finally {
    clearTimeout(timer);
  }
}

async function inlineScripts(html: string, baseUrl: string) {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const matches = [...html.matchAll(re)];
  const pageHost = new URL(baseUrl).hostname;

  // 1. 並行下載所有外部腳本，結果存在對應原位置的陣列裡
  const fetched = await Promise.all(
    matches.map(async ([, attrs]) => {
      if (/\btype\s*=\s*["']?module["']?/i.test(attrs)) return null;
      const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (!srcMatch) return null;

      try {
        const absUrl = new URL(srcMatch[1].replace(/&amp;/g, "&"), baseUrl).href;
        const targetHost = new URL(absUrl).hostname;
        if (targetHost !== pageHost && isPrivateHost(targetHost)) {
          return null;
        }
        const res = await doFetch(absUrl);
        if (!res.ok) {
          await res.body?.cancel();
          return null;
        }
        const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
        if (ctype.includes("text/html")) {
          await res.body?.cancel();
          return null;
        }
        return await decodeBody(res);
      } catch {
        return null;
      }
    }),
  );

  // 2. 嚴格依照 HTML 原本出現的順序組裝 stub，絕不依賴下載完成先後
  const scripts: string[] = [];
  const deferredStubs: string[] = [];
  let out = "";
  let lastIndex = 0;

  matches.forEach((m, i) => {
    const [fullTag, attrs] = m;
    const start = m.index!;
    out += html.slice(lastIndex, start);
    lastIndex = start + fullTag.length;

    const js = fetched[i];
    if (js === null) {
      out += fullTag;
      return;
    }

    const idx = scripts.push(js) - 1;
    const stub = `<script>window.__execPreloaded(${idx})</script>`;
    if (/\bdefer\b/i.test(attrs)) {
      deferredStubs.push(stub);
    } else {
      out += stub;
    }
  });

  out += html.slice(lastIndex);

  if (deferredStubs.length > 0) {
    const extra = "\n" + deferredStubs.join("\n") + "\n";
    const bodyCloseIdx = out.lastIndexOf("</body>");
    out = bodyCloseIdx >= 0
      ? out.slice(0, bodyCloseIdx) + extra + out.slice(bodyCloseIdx)
      : out + extra;
  }

  return { html: out, scripts };
}

// ── 瀏覽器環境 Mock ────────────────────────────────────────────
function installMocks(win: any) {
  // 1. 排程 API
  win.requestIdleCallback = (cb: Function) =>
    setTimeout(() => cb({ timeRemaining: () => 50 }), 1);

  // 2. navigator 探針
  const mockNav: Record<string, any> = {
    webdriver: false,
    deviceMemory: 8,
    hardwareConcurrency: 8,
    maxTouchPoints: 5,
    pdfViewerEnabled: true,
    connection: { effectiveType: "4g", rtt: 50, downlink: 10 },
    getBattery: async () => ({ charging: true, level: 1 }),
    getGamepads: () => [],
    mediaDevices: { enumerateDevices: async () => [] },
    permissions: { query: async () => ({ state: "prompt" }) },
    storage: { estimate: async () => ({ quota: 1073741824, usage: 0 }) },
    userAgentData: {
      brands: [{ brand: "Chromium", version: "120" }],
      mobile: true,
      platform: "Android",
      getHighEntropyValues: async () => ({
        platform: "Android",
        platformVersion: "14.0.0",
        model: "Pixel 8",
      }),
    },
  };
  for (const [key, val] of Object.entries(mockNav)) {
    try {
      Object.defineProperty(win.navigator, key, { value: val, configurable: true });
    } catch {}
  }

  // 3. Canvas / WebGL
  Object.defineProperty(win.HTMLCanvasElement.prototype, "getContext", {
    value: () => ({
      fillText: () => {},
      fillRect: () => {},
      measureText: () => ({ width: 10 }),
      getImageData: () => ({ data: new Uint8ClampedArray(16) }),
      getExtension: () => null,
      getSupportedExtensions: () => [],
      getParameter: () => "Mali-G715",
    }),
    configurable: true,
  });

  // 4. AudioContext / OfflineAudioContext
  const MockAudioCtx = class {
    destination = {};
    createOscillator() {
      return { type: "triangle", frequency: { value: 0 }, connect: () => {}, start: () => {} };
    }
    createAnalyser() {
      return { connect: () => {} };
    }
    createDynamicsCompressor() {
      return {
        threshold: { value: 0 },
        knee: { value: 0 },
        ratio: { value: 0 },
        attack: { value: 0 },
        release: { value: 0 },
        connect: () => {},
      };
    }
    startRendering() {
      return Promise.resolve({ getChannelData: () => new Float32Array(4500) });
    }
  };
  win.AudioContext = MockAudioCtx;
  win.webkitAudioContext = MockAudioCtx;
  win.OfflineAudioContext = MockAudioCtx;
  win.webkitOfflineAudioContext = MockAudioCtx;

  // 5. Performance Timing（YouTube CSI 測速必讀）
  if (!win.performance) win.performance = {};
  if (!win.performance.timing) {
    const now = Date.now();
    win.performance.timing = {
      navigationStart: now - 100,
      responseStart: now - 50,
      domLoading: now - 30,
    };
  }

  // 6. Trusted Types（Google SafeValues 必備）
  if (!win.trustedTypes) {
    win.trustedTypes = {
      createPolicy: (_name: string, rules: any) => rules,
      emptyHTML: "",
      emptyScript: "",
    };
  }

  // 7. Observer、可視狀態與常見建構子補齊
  const makeIOEntry = (target: any) => {
    const r = target?.getBoundingClientRect?.() ?? {
      top: 0, left: 0, width: 1280, height: 800, right: 1280, bottom: 800, x: 0, y: 0,
    };
    const rect = { ...r, x: r.left ?? 0, y: r.top ?? 0, toJSON() { return this; } };
    return {
      isIntersecting: true,
      intersectionRatio: 1,
      target,
      boundingClientRect: rect,
      intersectionRect: rect,
      rootBounds: {
        top: 0, left: 0, width: 1280, height: 800, right: 1280, bottom: 800, x: 0, y: 0,
        toJSON() { return this; },
      },
      time: performance.now(),
      isVisible: true,
    };
  };

  let ioTotal = 0;
  win.IntersectionObserver = class {
    private cb: any;
    private seen = new WeakSet<object>();
    constructor(cb: any) { this.cb = cb; }
    observe(target: any) {
      if (!target || this.seen.has(target)) return;
      this.seen.add(target);
      setTimeout(() => {
        if (ioTotal >= 300 || target.isConnected === false) return;
        ioTotal++;
        try { this.cb([makeIOEntry(target)], this); } catch {}
      }, 0);
    }
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };

  win.ResizeObserver = class {
    private cb: any;
    constructor(cb: any) { this.cb = cb; }
    observe(target: any) {
      setTimeout(() => {
        if (target && target.isConnected === false) return;
        try {
          this.cb([{ target, contentRect: { width: 1280, height: 800, top: 0, left: 0 } }], this);
        } catch {}
      }, 0);
    }
    unobserve() {}
    disconnect() {}
  };

  win.BroadcastChannel ??= class {
    postMessage() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  };
  win.matchMedia ??= (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return false; },
  });
  win.scrollTo ??= () => {};
  win.scroll ??= () => {};
  win.scrollBy ??= () => {};

  try {
    Object.defineProperty(win.document, "visibilityState", { get: () => "visible", configurable: true });
    Object.defineProperty(win.document, "hidden", { get: () => false, configurable: true });
  } catch {}
  win.document.hasFocus = () => true;

  const origGetRect = win.Element?.prototype?.getBoundingClientRect;
  if (win.Element?.prototype && origGetRect) {
    win.Element.prototype.getBoundingClientRect = function () {
      const rect = origGetRect.call(this);
      if (rect && rect.width === 0 && rect.height === 0) {
        return {
          x: 0,
          y: 0,
          top: 0,
          left: 0,
          bottom: 800,
          right: 1280,
          width: 1280,
          height: 800,
          toJSON() { return this; },
        };
      }
      return rect;
    };
  }

  // 8. 鎖死原生 HTMLElement，防止 WebComponents Polyfill 覆寫搞壞 DOM 工廠
  try {
    Object.defineProperty(win, "HTMLElement", {
      value: win.HTMLElement,
      writable: false,
      configurable: false,
    });
  } catch {}

  // 網路任務計數器（供 waitSettled 追蹤動態腳本、fetch 與 XHR）
  let pendingNet = 0;
  (win as any).__hasPendingNet = () => pendingNet > 0;
  (win as any).__waitNet = async () => {
    while (pendingNet > 0) {
      await new Promise((r) => setTimeout(r, 30));
    }
  };

  // 9. 全面攔截 <script> 與 <iframe>（DOM 掛載期間靜音原生 .src getter，全權交由 Deno 非同步載入）
  let suppressNativeSrc = false;
  const origSetAttr = win.Element.prototype.setAttribute;
  const origGetAttr = win.Element.prototype.getAttribute;
  const origRemoveAttr = win.Element.prototype.removeAttribute;

  const loadScriptViaDeno = (el: any, rawSrc: string) => {
    if (!rawSrc || /^(javascript|about|data|blob):/i.test(rawSrc)) return;
    if (el.type && el.type !== "text/javascript" && el.type !== "application/javascript") return;
    pendingNet++;
    queueMicrotask(async () => {
      try {
        const absUrl = new URL(rawSrc, win.location.href).href;
        guardPageRequest(win, new URL(absUrl));
        const res = await doFetch(absUrl);
        const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
        if (!res.ok || ctype.includes("text/html")) {
          await res.body?.cancel();
          el.dispatchEvent(new win.Event("error"));
          return;
        }
        const code = await decodeBody(res);
        win.eval(code);
        el.dispatchEvent(new win.Event("load"));
      } catch (e) {
        console.error(`[動態腳本錯誤] ${rawSrc}:`, e);
        el.dispatchEvent(new win.Event("error"));
      } finally {
        pendingNet--;
      }
    });
  };

  const loadIframeViaDeno = (el: any, rawSrc: string) => {
    if (!rawSrc || /^(javascript|about|data|blob):/i.test(rawSrc)) return;
    pendingNet++;
    queueMicrotask(async () => {
      try {
        for (let i = 0; i < 20 && !el.contentWindow; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const subWin = el.contentWindow;
        const subDoc = el.contentDocument;
        if (!subWin || !subDoc) return;

        const absUrl = new URL(rawSrc, win.location.href).href;
        guardPageRequest(win, new URL(absUrl));
        const res = await doFetch(absUrl);
        if (!res.ok) {
          await res.body?.cancel();
          el.dispatchEvent(new win.Event("error"));
          return;
        }

        const rawHtml = await decodeBody(res);
        const { html: subHtml, scripts: subScripts } = await inlineScripts(rawHtml, absUrl);

        subWin.addEventListener("error", (e: any) =>
          console.error("[子框架報錯]:", e.message, e.error)
        );
        subWin.console.error = (...args: unknown[]) =>
          console.error("[子框架Console錯誤]:", ...args);

        const origContentWinDesc = Object.getOwnPropertyDescriptor(el, "contentWindow");
        const contentWinProxy = new Proxy(subWin, {
          get(target, prop) {
            if (prop === "postMessage") {
              return (msg: any, targetOrigin?: string, transfer?: any) => {
                (globalThis as any).__currentPostSender = win;
                try {
                  return target.postMessage(msg, targetOrigin, transfer);
                } finally {
                  (globalThis as any).__currentPostSender = null;
                }
              };
            }
            const val = Reflect.get(target, prop, target);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
        if (!origContentWinDesc || origContentWinDesc.configurable) {
          try {
            Object.defineProperty(el, "contentWindow", {
              get: () => contentWinProxy,
              configurable: true,
            });
          } catch {}
        }

        const syncSubLocation = () => {
          subWin.happyDOM?.setURL?.(absUrl);
          if (subWin.location.href !== absUrl) {
            const u = new URL(absUrl);
            const rawLoc = subWin.location;
            const locProxy = new Proxy(rawLoc, {
              get(target, prop) {
                if (prop in u && typeof (u as any)[prop] === "string") {
                  return (u as any)[prop];
                }
                if (prop === "toString" || prop === "valueOf") return () => u.href;
                const val = Reflect.get(target, prop, target);
                return typeof val === "function" ? val.bind(target) : val;
              },
            });
            try {
              Object.defineProperty(subWin, "location", {
                get: () => locProxy,
                configurable: true,
              });
            } catch {}
          }
        };

        syncSubLocation();

        const wrapParentWithSender = (parentWin: any) => {
          if (!parentWin || parentWin === subWin) return parentWin;
          return new Proxy(parentWin, {
            get(target, prop) {
              if (prop === "postMessage") {
                return (msg: any, targetOrigin?: string, transfer?: any) => {
                  (globalThis as any).__currentPostSender = subWin;
                  try {
                    return target.postMessage(msg, targetOrigin, transfer);
                  } finally {
                    (globalThis as any).__currentPostSender = null;
                  }
                };
              }
              const val = Reflect.get(target, prop, target);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        };
        try {
          const parentProxy = wrapParentWithSender(subWin.parent);
          Object.defineProperty(subWin, "parent", { get: () => parentProxy, configurable: true });
          Object.defineProperty(subWin, "top", { get: () => parentProxy, configurable: true });
        } catch {}

        installMocks(subWin);
        (subWin as any).__execPreloaded = (idx: number) => {
          try { subWin.eval(subScripts[idx]); } catch {}
        };

        subDoc.open();
        syncSubLocation();
        subDoc.write(subHtml);
        subDoc.close();
        syncSubLocation();
        await waitSettled(subWin);

        el.dispatchEvent(new win.Event("load"));
        await waitSettled(subWin);
      } catch (e) {
        console.error("[子框架載入例外]:", e);
        el.dispatchEvent(new win.Event("error"));
      } finally {
        pendingNet--;
      }
    });
  };

  const scheduleCustomLoad = (node: any, willConnect: boolean) => {
    if (!node || typeof node !== "object") return;
    const targets: any[] = [];
    if (node.tagName === "SCRIPT" || node.tagName === "IFRAME") targets.push(node);
    if (typeof node.querySelectorAll === "function") {
      targets.push(...node.querySelectorAll("script, iframe"));
    }
    for (const el of targets) {
      const rawSrc = el.__proxySrc || origGetAttr.call(el, "src");
      if (!rawSrc) continue;
      el.__proxySrc = rawSrc;
      origRemoveAttr.call(el, "src");

      if ((willConnect || el.isConnected) && el.__proxyLoaded !== rawSrc) {
        el.__proxyLoaded = rawSrc;
        if (el.tagName === "SCRIPT") loadScriptViaDeno(el, rawSrc);
        else loadIframeViaDeno(el, rawSrc);
      }
    }
  };

  // 攔截 .src、setAttribute("src") 與 getAttribute("src")
  for (const Proto of [win.HTMLScriptElement?.prototype, win.HTMLIFrameElement?.prototype]) {
    if (!Proto) continue;
    Object.defineProperty(Proto, "src", {
      get() {
        return suppressNativeSrc ? "" : (this.__proxySrc ?? "");
      },
      set(val: string) {
        this.__proxySrc = String(val ?? "");
        origRemoveAttr.call(this, "src");
        if (this.isConnected) scheduleCustomLoad(this, true);
      },
      configurable: true,
    });
  }

  win.Element.prototype.setAttribute = function (name: string, val: string) {
    if (
      (this.tagName === "SCRIPT" || this.tagName === "IFRAME") &&
      name.toLowerCase() === "src"
    ) {
      this.__proxySrc = String(val ?? "");
      origRemoveAttr.call(this, "src");
      if (this.isConnected) scheduleCustomLoad(this, true);
      return;
    }
    return origSetAttr.call(this, name, val);
  };

  win.Element.prototype.getAttribute = function (name: string) {
    if (
      (this.tagName === "SCRIPT" || this.tagName === "IFRAME") &&
      name.toLowerCase() === "src" &&
      this.__proxySrc
    ) {
      return suppressNativeSrc ? null : this.__proxySrc;
    }
    return origGetAttr.call(this, name);
  };

  // DOM 掛載與 HTML 寫入時開啟 suppressNativeSrc，徹底靜音 Happy DOM 內部載入器
  for (const m of ["appendChild", "insertBefore", "replaceChild"] as const) {
    const orig = win.Node.prototype[m];
    win.Node.prototype[m] = function (...args: any[]) {
      const willConnect = Boolean(this.isConnected);
      scheduleCustomLoad(args[0], willConnect);
      suppressNativeSrc = true;
      try {
        return orig.apply(this, args);
      } finally {
        suppressNativeSrc = false;
      }
    };
  }

  for (const m of ["append", "prepend", "before", "after", "replaceWith"] as const) {
    const orig = win.Element.prototype[m];
    if (!orig) continue;
    win.Element.prototype[m] = function (...args: any[]) {
      const willConnect = Boolean(this.isConnected);
      for (const a of args) scheduleCustomLoad(a, willConnect);
      suppressNativeSrc = true;
      try {
        return orig.apply(this, args);
      } finally {
        suppressNativeSrc = false;
      }
    };
  }

  const htmlDesc = Object.getOwnPropertyDescriptor(win.Element.prototype, "innerHTML");
  if (htmlDesc?.set) {
    Object.defineProperty(win.Element.prototype, "innerHTML", {
      get: htmlDesc.get,
      set(val: string) {
        suppressNativeSrc = true;
        try {
          htmlDesc.set!.call(this, val);
        } finally {
          suppressNativeSrc = false;
        }
        scheduleCustomLoad(this, Boolean(this.isConnected));
      },
      configurable: true,
    });
  }

  for (const m of ["write", "writeln"] as const) {
    const orig = win.document[m]?.bind(win.document);
    if (!orig) continue;
    win.document[m] = (...args: any[]) => {
      suppressNativeSrc = true;
      try {
        orig(...args);
      } finally {
        suppressNativeSrc = false;
      }
      scheduleCustomLoad(win.document, true);
    };
  }

  // 10. 覆寫 window.fetch，繞過 Happy DOM 的嚴格 CORS 限制，改由 Deno 直接發請求
  win.fetch = async (input: any, init: any = {}) => {
    pendingNet++;
    try {
      const reqUrl = typeof input === "string" ? input : input?.url;
      const absUrl = new URL(reqUrl, win.location.href).href;
      guardPageRequest(win, new URL(absUrl));
      const headers = new Headers(init?.headers || input?.headers || {});
      if (!headers.has("User-Agent")) headers.set("User-Agent", UA);
      if (!headers.has("Referer")) headers.set("Referer", win.location.href);

      return await fetch(absUrl, {
        method: init?.method || input?.method || "GET",
        headers,
        body: init?.body,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } finally {
      pendingNet--;
    }
  };

  // 11. 覆寫 XMLHttpRequest 轉接至 win.fetch
  win.XMLHttpRequest = class MockXHR extends win.EventTarget {
    readyState = 0;
    status = 0;
    statusText = "";
    responseText = "";
    response: any = "";
    responseType = "";
    responseURL = "";
    withCredentials = false;
    timeout = 0;
    onload: ((e?: any) => void) | null = null;
    onerror: ((e?: any) => void) | null = null;
    onreadystatechange: ((e?: any) => void) | null = null;
    onloadend: ((e?: any) => void) | null = null;
    #method = "GET";
    #url = "";
    #headers: Record<string, string> = {};
    #resHeaders = new Headers();

    open(method: string, url: string) {
      this.#method = method;
      this.#url = url;
      this.readyState = 1;
    }
    setRequestHeader(k: string, v: string) {
      this.#headers[k] = v;
    }
    getResponseHeader(k: string) {
      return this.#resHeaders.get(k);
    }
    getAllResponseHeaders() {
      let out = "";
      this.#resHeaders.forEach((v, k) => (out += `${k}: ${v}\r\n`));
      return out;
    }
    abort() {}
    #fire(type: string) {
      const ev = new win.Event(type);
      (this as any)[`on${type}`]?.(ev);
      this.dispatchEvent(ev);
    }
    async send(body?: any) {
      try {
        const res = await win.fetch(this.#url, {
          method: this.#method,
          headers: this.#headers,
          body: body ?? undefined,
        });
        this.status = res.status;
        this.statusText = res.statusText;
        this.responseURL = res.url;
        this.#resHeaders = res.headers;
        const buf = await res.arrayBuffer();
        const txt = new TextDecoder().decode(buf);
        this.responseText = txt;
        if (this.responseType === "arraybuffer") this.response = buf;
        else if (this.responseType === "json") {
          try { this.response = JSON.parse(txt); } catch { this.response = null; }
        } else {
          this.response = txt;
        }
        this.readyState = 4;
        this.#fire("readystatechange");
        this.#fire("load");
        this.#fire("loadend");
      } catch {
        this.readyState = 4;
        this.#fire("error");
        this.#fire("loadend");
      }
    }
  };

  // 12. 跨框架 postMessage 橋接（避開 Happy DOM 跨 Realm source 檢查拋錯）
  win.postMessage = function (message: any, targetOrigin?: string) {
    const targetOrig = String(win.location.origin);
    if (
      targetOrigin &&
      targetOrigin !== "*" &&
      targetOrigin !== "/" &&
      targetOrigin !== targetOrig
    ) {
      return;
    }
    const sender = (globalThis as any).__currentPostSender || win;
    const senderOrig = String(sender?.location?.origin || targetOrig);
    queueMicrotask(() => {
      try {
        const ev = new win.MessageEvent("message", {
          data: message,
          origin: senderOrig,
          lastEventId: "",
        });
        Object.defineProperty(ev, "source", { get: () => sender, configurable: true });
        win.dispatchEvent(ev);
      } catch (err) {
        console.error("[postMessage派發失敗]:", err);
      }
    });
  };
}

// ── 抓取、渲染 ─────────────────────────────────────────────────
async function createRenderedWindow(
  targetUrl: string,
  init: FetchInit = {},
): Promise<Window> {
  const res = await doFetch(targetUrl, init);
  const finalUrl = res.url || targetUrl;
  const ctype = (res.headers.get("content-type") ?? "text/html").toLowerCase();

  if (!/html|xml|^text\/|json|javascript/.test(ctype)) {
    await res.body?.cancel();
    throw new Error(`不支援的內容類型: ${ctype}`);
  }

  let html = await decodeBody(res);
  let preloadedScripts: string[] = [];
  if (/html|xml/.test(ctype)) {
    const inlined = await inlineScripts(html, finalUrl);
    html = inlined.html;
    preloadedScripts = inlined.scripts;
  } else {
    html = `<pre>${escapeHtml(html)}</pre>`;
  }

  const win = new Window({
    url: finalUrl,
    width: 1280,
    height: 800,
    settings: {
      navigator: {
        userAgent: UA,
      },
      enableJavaScriptEvaluation: true,
      disableJavaScriptEvaluation: false,
      disableJavaScriptFileLoading: false,
      disableCSSFileLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  } as any);

  win.addEventListener("error", (e: any) =>
    console.error("[頁面報錯]:", e.message, e.error)
  );
  win.console.error = (...args: unknown[]) => console.error("[Console錯誤]:", ...args);

  installMocks(win);
  try {
    if (!win.global) Object.defineProperty(win, "global", { get: () => win, configurable: true });
    if (!win.self) Object.defineProperty(win, "self", { get: () => win, configurable: true });
  } catch {}

  (win as any).__execPreloaded = (idx: number) => {
    try {
      win.eval(preloadedScripts[idx]);
    } catch (e) {
      console.error(`[預載腳本執行錯誤 #${idx}]:`, e);
    }
  };

  win.document.write(html);
  await waitSettled(win);
  try {
    win.document.dispatchEvent(new win.Event("visibilitychange"));
    win.dispatchEvent(new win.Event("scroll"));
    win.dispatchEvent(new win.Event("resize"));
  } catch {}
  await waitSettled(win, 3_000);
  return win;
}

// ── 表單與文件檢索 ─────────────────────────────────────────────
function fillForm(form: HTMLFormElement, fields: URLSearchParams) {
  form.querySelectorAll("input[name], select[name], textarea[name]").forEach((node) => {
    const el = node as any;
    const type = String(el.type ?? "").toLowerCase();
    if (["submit", "button", "image", "reset", "file"].includes(type)) return;
    const vals = fields.getAll(el.name);
    if (type === "checkbox" || type === "radio") {
      el.checked = vals.includes(el.value);
    } else if (type === "select-multiple") {
      for (const o of Array.from(el.options) as any[]) o.selected = vals.includes(o.value);
    } else if (fields.has(el.name)) {
      el.value = vals[0];
    }
  });
}

function isClickable(el: Element): boolean {
  const tag = el.tagName;
  if (tag === "A") {
    const h = (el.getAttribute("href") ?? "").trim();
    if (h && h !== "#" && !/^javascript:/i.test(h)) return false;
  }
  if (tag === "BUTTON") {
    const type = (el.getAttribute("type") ?? "submit").toLowerCase();
    if (type === "reset") return false;
    if (type === "submit" && el.closest("form")) return false;
  }
  return true;
}

function allDocs(win: Window): Document[] {
  const frames = Array.from(win.document.querySelectorAll("iframe"));
  return [win.document, ...frames.map((f: any) => f.contentDocument).filter(Boolean)];
}

function findInDocs(win: Window, sel: string): Element | null {
  for (const d of allDocs(win)) {
    const el = d.querySelector(sel);
    if (el) return el;
  }
  return null;
}

async function submitForm(
  win: Window,
  sid: string,
  idx: string,
  params: URLSearchParams,
): Promise<Window> {
  const form = findInDocs(win, `[data-proxy-form="${idx}"]`) as HTMLFormElement | null;
  if (!form) return win;

  const fields = new URLSearchParams();
  for (const [k, v] of params) if (!k.startsWith("__")) fields.append(k, v);
  fillForm(form, fields);

  const notCanceled = form.dispatchEvent(
    new win.Event("submit", { bubbles: true, cancelable: true }),
  );
  await waitSettled(win);

  const action = form.getAttribute("action")?.trim() ?? "";
  if (!notCanceled || /^javascript:/i.test(action)) return win;

  const actionUrl = new URL(action || win.location.href, win.location.href);
  if (!/^https?:$/.test(actionUrl.protocol)) return win;

  const method = (form.getAttribute("method") ?? "get").toLowerCase();
  let next: Window;
  if (method === "post") {
    next = await createRenderedWindow(actionUrl.href, {
      method: "POST",
      body: fields.toString(),
    });
  } else {
    actionUrl.search = fields.toString();
    next = await createRenderedWindow(actionUrl.href);
  }
  await setSession(sid, next);
  return next;
}

// ── 產生給 w3m / elinks 的 HTML ─────────────────────────────────
function renderProxyHtml(win: Window, sid: string): Response {
  const doc = win.document;

  let formCounter = 0;
  let clickCounter = 0;
  for (const d of allDocs(win)) {
    d.querySelectorAll("[data-proxy-id], [data-proxy-form]").forEach((e) => {
      e.removeAttribute("data-proxy-id");
      e.removeAttribute("data-proxy-form");
    });
    d.querySelectorAll("form").forEach((f) =>
      f.setAttribute("data-proxy-form", String(formCounter++))
    );
    Array.from(d.querySelectorAll(CLICKABLE))
      .filter(isClickable)
      .forEach((el) => el.setAttribute("data-proxy-id", String(clickCounter++)));
  }

  const cloneDoc = doc.cloneNode(true) as Document;
  const baseUrl = win.location.href;

  // 0. 展開 <iframe> 內部文件（讓終端機瀏覽器也能直接看到並操作框架內的動態內容）
  const origIframes = Array.from(doc.querySelectorAll("iframe"));
  const cloneIframes = Array.from(cloneDoc.querySelectorAll("iframe"));
  origIframes.forEach((origFrame, idx) => {
    const target = cloneIframes[idx];
    if (!target) return;

    const frameDoc = origFrame.contentDocument;
    const frameBodyHtml = frameDoc?.body?.innerHTML?.trim();
    const frameUrl = origFrame.getAttribute("data-orig-src") || origFrame.src || "";

    if (frameBodyHtml) {
      const box = cloneDoc.createElement("div");
      box.setAttribute("data-iframe-src", frameUrl);
      box.innerHTML = frameBodyHtml;
      target.replaceWith(box);
    } else if (
      origFrame.hidden ||
      /display\s*:\s*none/i.test(origFrame.getAttribute("style") ?? "")
    ) {
      target.remove();
    } else if (/^https?:/i.test(frameUrl) && frameUrl !== baseUrl) {
      const link = cloneDoc.createElement("a");
      link.href = `/?url=${encodeURIComponent(frameUrl)}`;
      link.textContent = `[內嵌框架: ${origFrame.title || frameUrl}]`;
      target.replaceWith(link);
    } else {
      target.remove();
    }
  });

  // 清理主文件與剛展開的 iframe 裡的殘留腳本
  cloneDoc.querySelectorAll("script, noscript, meta[charset], meta[http-equiv]").forEach((e) => e.remove());

  // 1. 超連結
  cloneDoc.querySelectorAll("a[href]").forEach((a) => {
    const raw = (a.getAttribute("href") ?? "").trim();
    if (!raw || raw.startsWith("#") || /^(javascript|mailto|tel|data|blob):/i.test(raw)) return;
    try {
      const abs = new URL(raw, baseUrl);
      if (!/^https?:$/.test(abs.protocol)) return;
      a.setAttribute("href", `/?__sid=${sid}&url=${encodeURIComponent(abs.href)}`);
    } catch {}
  });

  // 2. 表單
  cloneDoc.querySelectorAll("form[data-proxy-form]").forEach((form) => {
    const mkHidden = (name: string, value: string) => {
      const i = cloneDoc.createElement("input");
      i.setAttribute("type", "hidden");
      i.setAttribute("name", name);
      i.setAttribute("value", value);
      return i;
    };
    form.setAttribute("action", "/");
    form.setAttribute("method", "GET");
    form.removeAttribute("enctype");
    form.removeAttribute("target");
    form.prepend(mkHidden("__sid", sid), mkHidden("__form", form.getAttribute("data-proxy-form")!));
  });

  // 3. 按鈕 → 實體連結
  cloneDoc.querySelectorAll("[data-proxy-id]").forEach((el) => {
    const id = el.getAttribute("data-proxy-id")!;
    const link = cloneDoc.createElement("a");
    link.setAttribute("href", `/?__sid=${sid}&__click=${id}`);

    const temp = el.cloneNode(true) as HTMLElement;
    temp.querySelectorAll("style, script").forEach((s) => s.remove());

    const label = (
      temp.textContent?.trim() ||
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      el.getAttribute("value") ||
      "點擊"
    ).replace(/\s+/g, " ");

    link.textContent = `[⚡${label}]`;
    el.replaceWith(link);
  });

  if (!cloneDoc.body?.textContent?.trim()) {
    const targetEl = doc.querySelector("#app") || doc.body;
    const cleanHtml = (targetEl?.innerHTML ?? "")
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/\s+/g, " ")
      .trim();
    console.error("[空白頁面 #app 結構]:", cleanHtml.slice(0, 2000));
    const p = cloneDoc.createElement("p");
    p.textContent = `[空白頁面: ${baseUrl} | origIframes: ${origIframes.length}]`;
    cloneDoc.body?.appendChild(p);
  }

  return new Response(cloneDoc.documentElement.outerHTML, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function redirectToSession(sid: string): Response {
  return new Response(null, { status: 303, headers: { location: `/?__sid=${sid}` } });
}

// ── 伺服器 ─────────────────────────────────────────────────────
Deno.serve({ hostname: "127.0.0.1", port: PORT }, async (req) => {
  if (req.headers.has("sec-fetch-site")) return text("Forbidden", 403);
  const host = req.headers.get("host");
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) {
    return text("Forbidden", 403);
  }

  const reqUrl = new URL(req.url);
  if (reqUrl.pathname !== "/") return text("Not Found", 404);

  const params = reqUrl.searchParams;
  const sid = params.get("__sid") || crypto.randomUUID();
  const clickIdx = params.get("__click");
  const formIdx = params.get("__form");
  let targetUrl = formIdx === null ? params.get("url") : null;

  try {
    let win = sessions.get(sid);

    if (targetUrl) {
      if (!/^https?:\/\//i.test(targetUrl)) targetUrl = `https://${targetUrl}`;
      let u: URL;
      try {
        u = new URL(targetUrl);
      } catch {
        return text("網址格式錯誤", 400);
      }
      if (!/^https?:$/.test(u.protocol)) return text("只支援 http/https", 400);
      win = await createRenderedWindow(u.href);
      await setSession(sid, win);
    }

    if (!win) {
      return text(`Usage: http://127.0.0.1:${PORT}/?url=https://example.com`, 400);
    }

    if (clickIdx !== null) {
      const el = findInDocs(win, `[data-proxy-id="${clickIdx}"]`) as HTMLElement | null;
      if (el) {
        el.click();
        await waitSettled(win);
      }
      return redirectToSession(sid);
    }

    if (formIdx !== null) {
      await submitForm(win, sid, formIdx, params);
      return redirectToSession(sid);
    }

    return renderProxyHtml(win, sid);
  } catch (err) {
    const e = err as Error;
    console.error("[主流程炸裂]:", e.stack || e);
    return text(`Render Error: ${e.message}`, 500);
  }
});
