import vm from "node:vm";
import {
  type Document,
  type Element,
  type HTMLElement,
  type HTMLFormElement,
  Window,
} from "npm:happy-dom@21";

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
  "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS = 15_000;
const SETTLE_TIMEOUT_MS = 15_000;
const CLICK_SETTLE_TIMEOUT_MS = 3_000;
const MAX_SESSIONS = 8;
const CLICKABLE =
  "button, [onclick], [role='button'], input[type='button'], [data-has-click]";
const BLOCKED_HOST =
  /(^|\.)(google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com)$/i;
const MIN_SVG_SIZE_PX = 24;
const SVG_DETAIL = (() => {
  try {
    return Deno.env.get("SVG_DETAIL") === "1";
  } catch {
    return false;
  }
})();

const sessions = new Map<string, Window>();
const jars = new Map<string, CookieJar>();

interface FetchInit {
  method?: string;
  body?: string;
}

// ── Cookie Jar ────────────────────────────────────────────────
interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  expires?: number;
  httpOnly: boolean;
}

class CookieJar {
  #cookies = new Map<string, StoredCookie>();

  saveFromResponse(res: Response, reqUrl: string) {
    const list = res.headers.getSetCookie?.() ?? [];
    for (const raw of list) this.setCookie(raw, reqUrl, true);
  }

  setCookie(raw: string, reqUrl: string, allowHttpOnly = false) {
    const parts = raw.split(";").map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const eq = parts[0].indexOf("=");
    if (eq <= 0) return;

    const u = new URL(reqUrl);
    const name = parts[0].slice(0, eq).trim();
    const value = parts[0].slice(eq + 1).trim();
    let domain = u.hostname.toLowerCase();
    let hostOnly = true;
    let path = u.pathname.slice(0, u.pathname.lastIndexOf("/") + 1) || "/";
    let expires: number | undefined;
    let httpOnly = false;

    for (const attr of parts.slice(1)) {
      const [k, ...vParts] = attr.split("=");
      const key = k.toLowerCase();
      const val = vParts.join("=").trim();
      if (key === "domain" && val) {
        domain = val.replace(/^\./, "").toLowerCase();
        hostOnly = false;
      } else if (key === "path" && val.startsWith("/")) {
        path = val;
      } else if (key === "max-age" && /^-?\d+$/.test(val)) {
        expires = Date.now() + Number(val) * 1000;
      } else if (key === "expires" && val) {
        const t = Date.parse(val);
        if (!Number.isNaN(t)) expires = t;
      } else if (key === "httponly") {
        httpOnly = true;
      }
    }

    if (!hostOnly) {
      const h = u.hostname.toLowerCase();
      if (!domain.includes(".") || !(h === domain || h.endsWith("." + domain))) {
        return;
      }
    }

    if (httpOnly && !allowHttpOnly) return;
    const storeKey = `${domain}|${path}|${name}`;
    if (expires !== undefined && expires <= Date.now()) {
      this.#cookies.delete(storeKey);
      return;
    }
    this.#cookies.set(storeKey, {
      name,
      value,
      domain,
      hostOnly,
      path,
      expires,
      httpOnly,
    });
  }

  getHeader(reqUrl: string, forDocument = false): string {
    const u = new URL(reqUrl);
    const host = u.hostname.toLowerCase();
    const now = Date.now();
    const matched: StoredCookie[] = [];

    for (const [key, c] of this.#cookies) {
      if (c.expires !== undefined && c.expires <= now) {
        this.#cookies.delete(key);
        continue;
      }
      if (forDocument && c.httpOnly) continue;
      const domainMatch = c.hostOnly
        ? host === c.domain
        : host === c.domain || host.endsWith("." + c.domain);
      if (domainMatch && u.pathname.startsWith(c.path)) {
        matched.push(c);
      }
    }
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }
}

function jarFor(sid: string): CookieJar {
  let jar = jars.get(sid);
  if (!jar) {
    jar = new CookieJar();
    jars.set(sid, jar);
  }
  return jar;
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

async function doFetch(
  url: string,
  init: FetchInit = {},
  jar?: CookieJar,
): Promise<Response> {
  const headers: Record<string, string> = { "User-Agent": UA };
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  if (jar) {
    const cookieStr = jar.getHeader(url, false);
    if (cookieStr) headers["Cookie"] = cookieStr;
  }
  const res = await fetch(url, {
    method: init.method ?? "GET",
    body: init.body,
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  jar?.saveFromResponse(res, res.url || url);
  return res;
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


function safeQSA<T = Element>(root: any, sel: string, win?: any): T[] {
  if (!root) return [];
  const saved = root.nodeType === 9 ? win?.__safeDocQSA : win?.__safeElQSA;
  const tryCall = (fn: any): T[] | null => {
    if (typeof fn !== "function") return null;
    try {
      return Array.from(fn.call(root, sel)) as T[];
    } catch {
      return null;
    }
  };
  return tryCall(saved) ?? tryCall(root.querySelectorAll) ?? [];
}

function snapshotPopulatedBlocks(win: Window): Set<Element> {
  return new Set(safeQSA<Element>(win.document, "div, li, article, section, tr", win));
}


function markFirstNewBlock(win: Window, before: Set<Element>): boolean {
  for (const el of safeQSA<Element>(win.document, "[data-scroll-anchor]", win)) {
    el.removeAttribute("data-scroll-anchor");
  }
  const firstNew = safeQSA<Element>(win.document, "div, li, article, section, tr", win).find(
    (el) => {
      if (before.has(el)) return false;
      if (el.closest("footer, [class*='footer'], nav, header, [class*='loading']")) return false;
      return (el.textContent ?? "").trim().length > 15;
    },
  );
  if (firstNew) {
    firstNew.setAttribute("data-scroll-anchor", "before");
    return true;
  }
  return false;
}


async function triggerScrollLoad(win: Window, markAnchor = false): Promise<boolean> {
  try {
    const before = markAnchor ? snapshotPopulatedBlocks(win) : null;
    const base = ((win as any).__virtualScrollY ?? 0) + 2000;
    (win as any).__virtualScrollY = base;
    const targets: any[] = [...((win as any).__scrollTargets ?? [win, win.document])];

    for (const pos of [base - 1000, base]) {
      for (const prop of ["scrollY", "pageYOffset"]) {
        Object.defineProperty(win, prop, { get: () => pos, configurable: true });
      }
      if (win.document?.documentElement) win.document.documentElement.scrollTop = pos;
      if (win.document?.body) win.document.body.scrollTop = pos;

      for (const t of targets) {
        if (t && t.nodeType === 1) {
          try { t.scrollTop = pos; } catch {}
        }
        try {
          t?.dispatchEvent?.(new win.Event("scroll", { bubbles: true }));
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 350));
    }
    await waitSettled(win, 3_000);
    return before ? markFirstNewBlock(win, before) : false;
  } catch {
    return false;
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
    jars.delete(k);
    await closeWin(w);
  }
}

async function waitSettled(win: Window, timeoutMs = SETTLE_TIMEOUT_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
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

async function inlineScripts(html: string, baseUrl: string, jar?: CookieJar) {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const matches = [...html.matchAll(re)];
  const hasNoModule = matches.some(([, attrs]) => /\bnomodule\b/i.test(attrs));
  const pageHost = new URL(baseUrl).hostname;

  // 1. 並行下載所有非 module 的外部腳本（保留 nomodule 傳統 bundle 供無 module 環境執行）
  const fetched = await Promise.all(
    matches.map(async ([, attrs]) => {
      if (/\btype\s*=\s*["']?module["']?/i.test(attrs)) return null;
      const srcMatch = /(?:^|\s)src\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (!srcMatch) return null;
      if (/challenges\.cloudflare\.com/i.test(srcMatch[1])) return null;

      try {
        const absUrl = new URL(srcMatch[1].replace(/&amp;/g, "&"), baseUrl).href;
        const targetHost = new URL(absUrl).hostname;
        if (BLOCKED_HOST.test(targetHost)) return null;
        if (targetHost !== pageHost && isPrivateHost(targetHost)) {
          return null;
        }
        const res = await doFetch(absUrl, {}, jar);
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

  // 2. 嚴格依照 HTML 原本出現的順序組裝 stub
  const scripts: string[] = [];
  const deferredStubs: string[] = [];
  let out = "";
  let lastIndex = 0;

  matches.forEach((m, i) => {
    const [fullTag, attrs, inlineBody] = m;
    const start = m.index!;
    out += html.slice(lastIndex, start);
    lastIndex = start + fullTag.length;

    if (/challenges\.cloudflare\.com/i.test(attrs)) return;
    if (hasNoModule && /\btype\s*=\s*["']?module["']?/i.test(attrs) && /(?:^|\s)src\s*=/i.test(attrs)) {
      return;
    }
    const srcMatch = /(?:^|\s)src\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (srcMatch) {
      try {
        const host = new URL(srcMatch[1].replace(/&amp;/g, "&"), baseUrl).hostname;
        if (BLOCKED_HOST.test(host)) return;
      } catch {}
    }

    const js = fetched[i];
    if (js === null) {
      // Happy DOM 執行內嵌 <script> 時會包在區域函式內，導致 var/function 無法掛到 window；
      // 將經典 JS 內嵌腳本也轉由 win.eval() 執行，並保留原屬性以支援 document.currentScript
      const typeMatch = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs);
      const isClassicJs = !typeMatch || /^(text|application)\/javascript$/i.test(typeMatch[1]);
      if (!srcMatch && isClassicJs && inlineBody.trim()) {
        const idx = scripts.push(inlineBody) - 1;
        out += `<script${attrs}>window.__execPreloaded(${idx})</script>`;
        return;
      }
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


  // 在 inlineScripts 的 out 處理階段加入：
  out = out.replace(/<link\b[^>]*\brel\s*=\s*["']?modulepreload["']?[^>]*>/gi, "");

  return { html: out, scripts };
}

// ── 瀏覽器環境 Mock ────────────────────────────────────────────
function installMocks(win: any, jar = new CookieJar()) {
  // 0. 同步 document.cookie（支援雙重提交 CSRF Token，如 Axios / Laravel XSRF-TOKEN）
  try {
    Object.defineProperty(win.document, "cookie", {
      get: () => jar.getHeader(win.location.href, true),
      set: (val: string) => jar.setCookie(String(val), win.location.href, false),
      configurable: true,
    });
  } catch {}

  // 1. 排程 API
  const origSetTimeout = win.setTimeout?.bind(win);
  if (origSetTimeout) {
    win.setTimeout = (cb: any, ms?: any, ...args: any[]) => {
      if (typeof cb !== "function" && typeof cb !== "string") return 0;
      return origSetTimeout(cb, ms, ...args);
    };
  }
  win.requestIdleCallback = (cb: Function) =>
    setTimeout(() => cb({ timeRemaining: () => 50 }), 1);
  // 將同一幀內的所有 rAF 合併到單一 16ms 計時器，避免 SPA/動畫庫爆量排程鎖死事件迴圈
  let rafSeq = 1;
  let rafFrames = 0;
  let rafTimer: ReturnType<typeof setTimeout> | null = null;
  const rafQueue = new Map<number, Function>();
  const flushRaf = () => {
    rafTimer = null;
    if (rafQueue.size === 0 || rafFrames >= 120) {
      rafQueue.clear();
      return;
    }
    rafFrames++;
    const ts = win.performance?.now?.() ?? performance.now();
    const batch = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of batch) {
      try {
        cb(ts);
      } catch (e) {
        console.error("[rAF回呼錯誤]:", e);
      }
    }
  };
  win.requestAnimationFrame = (cb: Function) => {
    if (typeof cb !== "function" || rafFrames >= 120) return 0;
    const id = rafSeq++;
    rafQueue.set(id, cb);
    if (rafTimer === null) {
      rafTimer = globalThis.setTimeout(flushRaf, 16);
    }
    return id;
  };
  win.cancelAnimationFrame = (id: number) => {
    rafQueue.delete(id);
    if (rafQueue.size === 0 && rafTimer !== null) {
      globalThis.clearTimeout(rafTimer);
      rafTimer = null;
    }
  };
  // 防止頁面 JS 的無窮 queueMicrotask 迴圈餓死 setTimeout / waitSettled 而卡死整個 proxy
  const origQueueMicrotask = win.queueMicrotask?.bind(win);
  if (origQueueMicrotask) {
    let qmInTurn = 0;
    let qmTotal = 0;
    let qmResetScheduled = false;
    win.queueMicrotask = (cb: VoidFunction) => {
      if (typeof cb !== "function") return;
      if (++qmTotal > 5000) return;
      qmInTurn++;
      if (!qmResetScheduled) {
        qmResetScheduled = true;
        globalThis.setTimeout(() => {
          qmInTurn = 0;
          qmResetScheduled = false;
        }, 0);
      }
      if (qmInTurn > 200) {
        globalThis.setTimeout(() => {
          try { cb(); } catch (e) { console.error("[Microtask錯誤]:", e); }
        }, 0);
        return;
      }
      origQueueMicrotask(cb);
    };
  }

  // 2. navigator 探針與 screen 尺寸同步（1280x800，統一為 Linux aarch64 桌面 Chrome 140）
  const mockNav: Record<string, any> = {
    webdriver: false,
    deviceMemory: 8,
    hardwareConcurrency: 8,
    maxTouchPoints: 0,
    vendor: "Google Inc.",
    productSub: "20030107",
    platform: "Linux aarch64",
    pdfViewerEnabled: true,
    connection: { effectiveType: "4g", rtt: 50, downlink: 10 },
    getBattery: async () => ({ charging: true, level: 1 }),
    getGamepads: () => [],
    mediaDevices: { enumerateDevices: async () => [] },
    permissions: { query: async () => ({ state: "prompt" }) },
    storage: { estimate: async () => ({ quota: 1073741824, usage: 0 }) },
    userAgentData: {
      brands: [
        { brand: "Chromium", version: "140" },
        { brand: "Google Chrome", version: "140" },
        { brand: "Not=A?Brand", version: "24" },
      ],
      mobile: false,
      platform: "Linux",
      getHighEntropyValues: async () => ({
        architecture: "arm",
        bitness: "64",
        brands: [
          { brand: "Chromium", version: "140" },
          { brand: "Google Chrome", version: "140" },
          { brand: "Not=A?Brand", version: "24" },
        ],
        mobile: false,
        model: "",
        platform: "Linux",
        platformVersion: "6.8.0",
        uaFullVersion: "140.0.0.0",
      }),
    },
  };
  for (const [key, val] of Object.entries(mockNav)) {
    try {
      Object.defineProperty(win.navigator, key, { value: val, configurable: true });
    } catch {}
  }

  if (win.screen) {
    const screenMetrics: Record<string, number> = {
      width: 1280,
      height: 800,
      availWidth: 1280,
      availHeight: 800,
      colorDepth: 24,
      pixelDepth: 24,
    };
    for (const [k, v] of Object.entries(screenMetrics)) {
      try {
        Object.defineProperty(win.screen, k, { get: () => v, configurable: true });
      } catch {}
    }
  }

  // 3. Canvas / WebGL（無論 getContext 傳入什麼參數，一律回傳完整 2D + WebGL 聯集 Mock）
  if (win.HTMLCanvasElement?.prototype) {
    const createGrad = () => ({ addColorStop() {} });
    Object.defineProperty(win.HTMLCanvasElement.prototype, "getContext", {
      value: function () {
        return {
          canvas: this,
          fillStyle: "#000000",
          strokeStyle: "#000000",
          font: "10px sans-serif",
          fillText() {},
          strokeText() {},
          fillRect() {},
          clearRect() {},
          strokeRect() {},
          measureText: (t: string) => ({ width: (t?.length ?? 1) * 8 }),
          getImageData: (_x = 0, _y = 0, w = 1, h = 1) => ({
            data: new Uint8ClampedArray(Math.max(16, w * h * 4)),
            width: w,
            height: h,
          }),
          putImageData() {},
          createImageData: (w = 1, h = 1) => ({
            data: new Uint8ClampedArray(Math.max(16, w * h * 4)),
            width: w,
            height: h,
          }),
          createLinearGradient: createGrad,
          createRadialGradient: createGrad,
          createConicGradient: createGrad,
          createPattern: () => ({}),
          beginPath() {},
          closePath() {},
          moveTo() {},
          lineTo() {},
          bezierCurveTo() {},
          quadraticCurveTo() {},
          arc() {},
          rect() {},
          fill() {},
          stroke() {},
          clip() {},
          isPointInPath: () => false,
          save() {},
          restore() {},
          scale() {},
          rotate() {},
          translate() {},
          transform() {},
          setTransform() {},
          drawImage() {},
          getExtension: () => null,
          getSupportedExtensions: () => [],
          getParameter: (pname: number) => {
            switch (pname) {
              case 0x1f00: // VENDOR
              case 0x9245: // UNMASKED_VENDOR_WEBGL
                return "Google Inc. (ARM)";
              case 0x1f01: // RENDERER
                return "WebKit WebGL";
              case 0x9246: // UNMASKED_RENDERER_WEBGL
                return "ANGLE (ARM, Mali-G715, OpenGL ES 3.2)";
              case 0x1f02: // VERSION
                return "WebGL 1.0 (OpenGL ES 2.0 Chromium)";
              case 0x8b8c: // SHADING_LANGUAGE_VERSION
                return "WebGL GLSL ES 1.0 (OpenGL ES GLSL ES 1.0 Chromium)";
              case 0x0d33: // MAX_TEXTURE_SIZE
              case 0x851c: // MAX_CUBE_MAP_TEXTURE_SIZE
              case 0x84e8: // MAX_RENDERBUFFER_SIZE
                return 16384;
              case 0x8872: // MAX_TEXTURE_IMAGE_UNITS
              case 0x8b4c: // MAX_VERTEX_TEXTURE_IMAGE_UNITS
              case 0x8b4d: // MAX_COMBINED_TEXTURE_IMAGE_UNITS
              case 0x8869: // MAX_VERTEX_ATTRIBS
                return 16;
              default:
                return 0;
            }
          },
        };
      },
      configurable: true,
    });
  }


  // 4. AudioContext / OfflineAudioContext
  const MockAudioCtx = class {
    sampleRate: number;
    state = "running";
    destination = {
      maxChannelCount: 2,
      channelCount: 2,
      numberOfInputs: 1,
      numberOfOutputs: 0,
    };
    constructor(_channels?: number, _length?: number, sampleRate?: number) {
      this.sampleRate = typeof sampleRate === "number" && sampleRate > 0 ? sampleRate : 48000;
    }
    createOscillator() {
      return {
        type: "triangle",
        frequency: {
          value: 0,
          setValueAtTime: () => {},
          linearRampToValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
        },
        connect: () => {},
        start: () => {},
      };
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
      (win as any).__hasInfiniteScroll = true;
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
    private seen = new WeakSet<object>();
    constructor(cb: any) { this.cb = cb; }
    observe(target: any) {
      if (!target || this.seen.has(target)) return;
      this.seen.add(target);
      setTimeout(() => {
        if (target.isConnected === false) return;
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

  // 標記直接透過 addEventListener 綁定 click 或 scroll 的元素／視窗
  const scrollTargets = new Set<any>([win, win.document]);
  (win as any).__scrollTargets = scrollTargets;

  for (const target of [
    win,
    win.document,
    win.EventTarget?.prototype,
    win.Element?.prototype,
    win.HTMLElement?.prototype,
  ]) {
    if (!target?.addEventListener) continue;
    const orig = target.addEventListener;
    target.addEventListener = function (type: string, ...rest: any[]) {
      if (type === "click" && (this as any)?.nodeType === 1) {
        (this as any).setAttribute?.("data-has-click", "");
      }
      if (type === "scroll") {
        (win as any).__hasInfiniteScroll = true;
        if (this) scrollTargets.add(this);
      }
      return orig.call(this, type, ...rest);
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
        const targetU = new URL(absUrl);
        if (BLOCKED_HOST.test(targetU.hostname)) {
          el.dispatchEvent(new win.Event("error"));
          return;
        }
        guardPageRequest(win, targetU);
        const res = await doFetch(absUrl, {}, jar);
        const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
        if (!res.ok || ctype.includes("text/html")) {
          await res.body?.cancel();
          el.dispatchEvent(new win.Event("error"));
          return;
        }
        console.error(`[動態JS載入] ${res.status} ${absUrl}`);
        const code = await decodeBody(res);
        win.eval(code);
        el.dispatchEvent(new win.Event("load"));
      } catch (e) {
        console.error(`[動態腳本錯誤] ${rawSrc}:`, e);
        el.dispatchEvent(new win.Event("error"));
      } finally {
        setTimeout(() => {
          pendingNet--;
        }, 50);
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
        const res = await doFetch(absUrl, {}, jar);
        if (!res.ok) {
          await res.body?.cancel();
          el.dispatchEvent(new win.Event("error"));
          return;
        }

        const rawHtml = await decodeBody(res);
        const { html: subHtml, scripts: subScripts } = await inlineScripts(
          rawHtml,
          absUrl,
          jar,
        );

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

        installMocks(subWin, jar);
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

  const removeNativeSrc = (el: any) => {
    const prev = suppressNativeSrc;
    suppressNativeSrc = true;
    try {
      origRemoveAttr.call(el, "src");
    } finally {
      suppressNativeSrc = prev;
    }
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
      removeNativeSrc(el);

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
        removeNativeSrc(this);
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
      removeNativeSrc(this);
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

  // 10. 覆寫 window.fetch，繞過 Happy DOM 的嚴格 CORS 限制並自動維護 Cookie Jar
  win.fetch = async (input: any, init: any = {}) => {
    const reqUrl = typeof input === "string" ? input : input?.url;
    let absUrl: string;
    let targetU: URL;
    try {
      absUrl = new URL(reqUrl, win.location.href).href;
      targetU = new URL(absUrl);
    } catch {
      throw new TypeError("Failed to fetch");
    }
    if (!/^(https?|data|blob):$/.test(targetU.protocol)) {
      throw new TypeError("Failed to fetch");
    }

    pendingNet++;
    try {
      if (BLOCKED_HOST.test(targetU.hostname)) {
        return new Response(null, { status: 204 });
      }
      const pageU = new URL(win.location.href);
      guardPageRequest(win, targetU);

      const headers = new Headers(init?.headers || input?.headers || {});
      const method = (init?.method || input?.method || "GET").toUpperCase();
      if (!headers.has("User-Agent")) headers.set("User-Agent", UA);
      if (!headers.has("Referer")) headers.set("Referer", win.location.href);
      if (!headers.has("Origin") && method !== "GET" && method !== "HEAD") {
        headers.set("Origin", pageU.origin);
      }

      const creds = init?.credentials ?? input?.credentials ?? "same-origin";
      const shouldSendCookie =
        creds === "include" ||
        (creds === "same-origin" && targetU.origin === pageU.origin);
      if (shouldSendCookie && !headers.has("Cookie")) {
        const cookieStr = jar.getHeader(absUrl, false);
        if (cookieStr) headers.set("Cookie", cookieStr);
      }

      const res = await fetch(absUrl, {
        method,
        headers,
        body: init?.body,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      jar.saveFromResponse(res, absUrl);

      console.error(`[Fetch] ${method} ${res.status} ${absUrl}`);
      if (!res.ok) {
        const errTxt = await res.clone().text().catch(() => "");
        console.error(`[Fetch錯誤內容]:`, errTxt.slice(0, 300));
      }
      return res;
    } catch (e) {
      console.error("[win.fetch 內部例外]:", e);
      throw e;
    } finally {
      setTimeout(() => {
        pendingNet--;
      }, 50);
    }
  };

  // 11. 覆寫 XMLHttpRequest 轉接至 win.fetch
  win.XMLHttpRequest = class MockXHR {
    static UNSENT = 0;
    static OPENED = 1;
    static HEADERS_RECEIVED = 2;
    static LOADING = 3;
    static DONE = 4;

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
    onabort: ((e?: any) => void) | null = null;
    ontimeout: ((e?: any) => void) | null = null;

    #method = "GET";
    #url = "";
    #headers: Record<string, string> = {};
    #resHeaders = new Headers();
    #listeners = new Map<string, Set<Function>>();

    addEventListener(type: string, cb: any) {
      if (typeof cb !== "function") return;
      if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
      this.#listeners.get(type)!.add(cb);
    }
    removeEventListener(type: string, cb: any) {
      this.#listeners.get(type)?.delete(cb);
    }
    dispatchEvent(ev: any) {
      const set = this.#listeners.get(ev.type);
      if (set) {
        for (const cb of [...set]) {
          try { cb.call(this, ev); } catch (e) { console.error("[XHR監聽器錯誤]:", e); }
        }
      }
      return true;
    }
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
      Object.defineProperty(ev, "target", { value: this });
      Object.defineProperty(ev, "currentTarget", { value: this });
      const handler = (this as any)[`on${type}`];
      if (typeof handler === "function") {
        try { handler.call(this, ev); } catch (e) { console.error(`[XHR on${type}錯誤]:`, e); }
      }
      this.dispatchEvent(ev);
    }
    async send(body?: any) {
      try {
        const upperMethod = (this.#method || "GET").toUpperCase();
        const res = await win.fetch(this.#url, {
          method: upperMethod,
          headers: this.#headers,
          body: upperMethod === "GET" || upperMethod === "HEAD" ? undefined : (body ?? undefined),
          credentials: this.withCredentials ? "include" : "same-origin",
        });
        this.status = res.status;
        this.statusText = res.statusText;
        this.responseURL = res.url;
        this.#resHeaders = res.headers;

        const buf = await res.arrayBuffer();
        const charset = /charset=["']?([\w-]+)/i.exec(
          res.headers.get("content-type") ?? "",
        )?.[1];
        let txt: string;
        try {
          txt = new TextDecoder(charset ?? "utf-8").decode(buf);
        } catch {
          txt = new TextDecoder("utf-8").decode(buf);
        }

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
        this.#fire("readystatechange");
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

  // 13. 獨立 vm context 的 Web Worker 與記憶體版 IndexedDB
  win.Worker = class MockWorker {
    onmessage: ((e: any) => void) | null = null;
    onerror: ((e: any) => void) | null = null;
    #listeners = new Map<string, Set<Function>>();
    #workerListeners = new Map<string, Set<Function>>();
    #workerSelf: any;
    #ready: Promise<void>;
    #terminated = false;

    constructor(rawUrl: string) {
      const absUrl = new URL(String(rawUrl), win.location.href).href;
      guardPageRequest(win, new URL(absUrl));

      const workerSelf: any = {
        location: new URL(absUrl),
        navigator: win.navigator,
        console: win.console,
        fetch: (...args: any[]) => win.fetch(...args),
        XMLHttpRequest: win.XMLHttpRequest,
        AbortController: win.AbortController ?? globalThis.AbortController,
        AbortSignal: win.AbortSignal ?? globalThis.AbortSignal,
        Blob: win.Blob ?? globalThis.Blob,
        FormData: win.FormData ?? globalThis.FormData,
        crypto: win.crypto ?? globalThis.crypto,
        atob: globalThis.atob,
        btoa: globalThis.btoa,
        setTimeout: win.setTimeout.bind(win),
        clearTimeout: win.clearTimeout.bind(win),
        setInterval: win.setInterval.bind(win),
        clearInterval: win.clearInterval.bind(win),
        Promise: win.Promise ?? globalThis.Promise,
        URL: win.URL ?? globalThis.URL,
        URLSearchParams: win.URLSearchParams ?? globalThis.URLSearchParams,
        Headers: win.Headers ?? globalThis.Headers,
        Request: win.Request ?? globalThis.Request,
        Response: win.Response ?? globalThis.Response,
        TextEncoder: win.TextEncoder ?? globalThis.TextEncoder,
        TextDecoder: win.TextDecoder ?? globalThis.TextDecoder,
        indexedDB: win.indexedDB,
        onmessage: null,
        onerror: null,
        addEventListener: (type: string, cb: any) => {
          if (typeof cb !== "function") return;
          if (!this.#workerListeners.has(type)) this.#workerListeners.set(type, new Set());
          this.#workerListeners.get(type)!.add(cb);
        },
        removeEventListener: (type: string, cb: any) => {
          this.#workerListeners.get(type)?.delete(cb);
        },
        postMessage: (data: any) => {
          if (data?.error) {
            console.error("[Worker回傳錯誤]:", data.error);
          }
          if (this.#terminated) return;
          queueMicrotask(() => {
            if (this.#terminated) return;
            const ev = { data, target: this, currentTarget: this };
            try { this.onmessage?.(ev); } catch (e) { console.error("[Worker onmessage錯誤]:", e); }
            for (const cb of [...(this.#listeners.get("message") ?? [])]) {
              try { cb.call(this, ev); } catch (e) { console.error("[Worker監聽錯誤]:", e); }
            }
          });
        },
        close: () => this.terminate(),
      };

      workerSelf.self = workerSelf;
      workerSelf.globalThis = workerSelf;
      workerSelf.window = workerSelf;
      this.#workerSelf = workerSelf;

      pendingNet++;
      this.#ready = (async () => {
        try {
          const res = await doFetch(absUrl, {}, jar);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const code = await decodeBody(res);
          vm.runInContext(code, vm.createContext(workerSelf), { filename: absUrl });
        } catch (e) {
          console.error(`[Worker載入失敗] ${absUrl}:`, e);
          const errEv = { message: String(e), error: e };
          this.onerror?.(errEv);
          for (const cb of [...(this.#listeners.get("error") ?? [])]) {
            try { cb.call(this, errEv); } catch {}
          }
        } finally {
          setTimeout(() => { pendingNet--; }, 50);
        }
      })();
    }

    addEventListener(type: string, cb: any) {
      if (typeof cb !== "function") return;
      if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
      this.#listeners.get(type)!.add(cb);
    }

    removeEventListener(type: string, cb: any) {
      this.#listeners.get(type)?.delete(cb);
    }

    dispatchEvent(ev: any) {
      for (const cb of [...(this.#listeners.get(ev.type) ?? [])]) {
        try { cb.call(this, ev); } catch {}
      }
      return true;
    }

    postMessage(data: any) {
      if (this.#terminated) return;
      this.#ready.then(() => {
        if (this.#terminated) return;
        const ev = { data, target: this.#workerSelf, currentTarget: this.#workerSelf };
        try { this.#workerSelf.onmessage?.(ev); } catch (e) { console.error("[Worker內部onmessage錯誤]:", e); }
        for (const cb of [...(this.#workerListeners.get("message") ?? [])]) {
          try { cb.call(this.#workerSelf, ev); } catch (e) { console.error("[Worker內部監聽錯誤]:", e); }
        }
      });
    }

    terminate() {
      this.#terminated = true;
    }
  };

  if (!win.indexedDB) {
    const stores = new Map<string, Map<any, any>>();
    const makeReq = (result: any = undefined) => {
      const req: any = {
        result,
        error: null,
        onsuccess: null,
        onerror: null,
        addEventListener(type: string, cb: Function) {
          if (type === "success") this.onsuccess = cb;
          if (type === "error") this.onerror = cb;
        },
        removeEventListener() {},
      };
      queueMicrotask(() => req.onsuccess?.({ target: req }));
      return req;
    };
    const makeStore = (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      const map = stores.get(name)!;
      return {
        name,
        createIndex: () => ({}),
        index: () => ({ get: () => makeReq(undefined), getAll: () => makeReq([]) }),
        get: (k: any) => makeReq(map.get(k)),
        getAll: () => makeReq([...map.values()]),
        getAllKeys: () => makeReq([...map.keys()]),
        put: (v: any, k?: any) => { map.set(k ?? v?.id ?? Math.random(), v); return makeReq(k); },
        add: (v: any, k?: any) => { map.set(k ?? v?.id ?? Math.random(), v); return makeReq(k); },
        delete: (k: any) => { map.delete(k); return makeReq(undefined); },
        clear: () => { map.clear(); return makeReq(undefined); },
        openCursor: () => makeReq(null),
      };
    };
    const fakeDB: any = {
      objectStoreNames: {
        contains: (n: string) => stores.has(n),
        get length() { return stores.size; },
      },
      createObjectStore: (n: string) => makeStore(n),
      deleteObjectStore: (n: string) => stores.delete(n),
      transaction: (names: string | string[]) => {
        const list = Array.isArray(names) ? names : [names];
        const tx: any = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: (n: string) => makeStore(n || list[0]),
          abort() {},
        };
        queueMicrotask(() => tx.oncomplete?.({ target: tx }));
        return tx;
      },
      close() {},
    };
    win.indexedDB = {
      open: () => {
        const tx: any = {
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore: (n: string) => makeStore(n),
          abort() {},
        };
        const req: any = {
          result: fakeDB,
          transaction: tx,
          readyState: "pending",
          error: null,
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
          addEventListener(type: string, cb: Function) {
            if (type === "success") this.onsuccess = cb;
            if (type === "error") this.onerror = cb;
            if (type === "upgradeneeded") this.onupgradeneeded = cb;
          },
          removeEventListener() {},
        };
        queueMicrotask(() => {
          req.readyState = "done";
          req.onupgradeneeded?.({ target: req, oldVersion: 0, newVersion: 1 });
          tx.oncomplete?.({ target: tx });
          req.onsuccess?.({ target: req });
        });
        return req;
      },
      deleteDatabase: () => makeReq(undefined),
    };
  }

  // 14. 容錯處理非標準 CSS 選擇器，並保留原生 querySelectorAll 供代理自身安全使用
  if (win.Node?.prototype?.cloneNode) {
    win.__safeCloneNode = win.Node.prototype.cloneNode;
  }
  if (win.Document?.prototype?.querySelectorAll) {
    win.__safeDocQSA = win.Document.prototype.querySelectorAll;
  }
  if (win.Element?.prototype?.querySelectorAll) {
    win.__safeElQSA = win.Element.prototype.querySelectorAll;
  }
  for (const Proto of [win.Element?.prototype, win.Document?.prototype, win.DocumentFragment?.prototype]) {
    if (Proto?.querySelectorAll) {
      const origQSA = Proto.querySelectorAll;
      Proto.querySelectorAll = function (selector: string) {
        try {
          return origQSA.call(this, selector);
        } catch {
          return win.document.createDocumentFragment().childNodes;
        }
      };
    }
    if (Proto?.querySelector) {
      const origQS = Proto.querySelector;
      Proto.querySelector = function (selector: string) {
        try {
          return origQS.call(this, selector);
        } catch {
          return null;
        }
      };
    }
  }

  // 15. 防止 CustomElement 重複註冊拋錯（如 lite-youtube）
  if (win.customElements?.define) {
    const origDefine = win.customElements.define.bind(win.customElements);
    win.customElements.define = (name: string, constructor: any, options?: any) => {
      if (!win.customElements.get(name)) {
        origDefine(name, constructor, options);
      }
    };
  }
  
  // 16. 攔截 el.onclick = fn 屬性賦值，補標可點擊記號
const onclickDesc = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, "onclick");
if (onclickDesc?.set) {
  Object.defineProperty(win.HTMLElement.prototype, "onclick", {
    get: onclickDesc.get,
    set(fn: any) {
      if (typeof fn === "function") this.setAttribute?.("data-has-click", "");
      onclickDesc.set!.call(this, fn);
    },
    configurable: true,
  });
}

// 17. 模擬基本排版幾何屬性，讓無窮捲動與可見度偵測能通過檢查
const defineMetric = (proto: any, prop: string, val: number) => {
  const desc = Object.getOwnPropertyDescriptor(proto, prop);
  Object.defineProperty(proto, prop, {
    get() {
      const orig = desc?.get?.call(this);
      return orig || val;
    },
    configurable: true,
  });
};
defineMetric(win.HTMLElement.prototype, "scrollHeight", 2400);
defineMetric(win.HTMLElement.prototype, "clientHeight", 800);
defineMetric(win.HTMLElement.prototype, "offsetHeight", 40);

const origOffsetParent = Object.getOwnPropertyDescriptor(win.HTMLElement.prototype, "offsetParent");
Object.defineProperty(win.HTMLElement.prototype, "offsetParent", {
  get() {
    const orig = origOffsetParent?.get?.call(this);
    if (orig !== undefined && orig !== null) return orig;
    if ((this as HTMLElement).style?.display === "none") return null;
    return (this as HTMLElement).parentElement || win.document.body;
  },
  configurable: true,
});


  // 18. 補齊 ElementInternals（Lit / Shoelace / 現代 Web Components 必備）
  if (win.HTMLElement?.prototype && !win.HTMLElement.prototype.attachInternals) {
    win.HTMLElement.prototype.attachInternals = function () {
      const states = new Set<string>();
      return {
        shadowRoot: this.shadowRoot ?? null,
        form: this.closest?.("form") ?? null,
        states: {
          add: (s: string) => states.add(s),
          delete: (s: string) => states.delete(s),
          has: (s: string) => states.has(s),
          clear: () => states.clear(),
          get size() { return states.size; },
          [Symbol.iterator]: () => states[Symbol.iterator](),
        },
        willValidate: false,
        validity: {
          badInput: false, customError: false, patternMismatch: false,
          rangeOverflow: false, rangeUnderflow: false, stepMismatch: false,
          tooLong: false, tooShort: false, typeMismatch: false,
          valueMissing: false, valid: true,
        },
        validationMessage: "",
        labels: [],
        setFormValue() {},
        setValidity() {},
        checkValidity: () => true,
        reportValidity: () => true,
        // ARIA mixin 屬性（元件常直接讀取或賦值）
        role: null,
        ariaAtomic: null, ariaAutoComplete: null, ariaBusy: null,
        ariaChecked: null, ariaColCount: null, ariaColIndex: null,
        ariaColSpan: null, ariaCurrent: null, ariaDisabled: null,
        ariaExpanded: null, ariaHasPopup: null, ariaHidden: null,
        ariaInvalid: null, ariaKeyShortcuts: null, ariaLabel: null,
        ariaLevel: null, ariaLive: null, ariaModal: null,
        ariaMultiLine: null, ariaMultiSelectable: null, ariaOrientation: null,
        ariaPlaceholder: null, ariaPosInSet: null, ariaPressed: null,
        ariaReadOnly: null, ariaRelevant: null, ariaRequired: null,
        ariaRoleDescription: null, ariaRowCount: null, ariaRowIndex: null,
        ariaRowSpan: null, ariaSelected: null, ariaSetSize: null,
        ariaSort: null, ariaValueMax: null, ariaValueMin: null,
        ariaValueNow: null, ariaValueText: null,
      };
    };
  }


  // 19. 防止 Lit/WebComponents 將 undefined 賦值給 input.type 導致 Happy DOM 內部崩潰
  const inputTypeDesc = Object.getOwnPropertyDescriptor(win.HTMLInputElement?.prototype, "type");
  if (inputTypeDesc?.set) {
    Object.defineProperty(win.HTMLInputElement.prototype, "type", {
      get: inputTypeDesc.get,
      set(val: any) {
        inputTypeDesc.set!.call(this, val == null ? "text" : String(val));
      },
      configurable: true,
    });
  }


  // 21. 橋接 Deno 原生全域 API、保護 Google Closure 命名空間 _、並攔截 JS 頁面跳轉
  if (!win.structuredClone && typeof globalThis.structuredClone === "function") {
    win.structuredClone = globalThis.structuredClone;
  }
  if (!win.queueMicrotask && typeof globalThis.queueMicrotask === "function") {
    win.queueMicrotask = globalThis.queueMicrotask;
  }

  let _googleNs: any = { _DumpException() {} };
  try {
    Object.defineProperty(win, "_", {
      get: () => _googleNs,
      set(val: any) {
        _googleNs = val && typeof val === "object" ? val : {};
        if (typeof _googleNs._DumpException !== "function") {
          _googleNs._DumpException = () => {};
        }
      },
      configurable: true,
    });
  } catch {}

  // 攔截 location.assign / location.replace，記錄 JS 觸發的跳轉目標
  const recordNav = (url: string) => {
    try {
      const abs = new URL(String(url), win.location.href).href;
      if (/^https?:/.test(abs) && abs !== win.location.href) {
        (win as any).__pendingNavUrl = abs;
      }
    } catch {}
  };
  try {
    win.location.assign = (url: string) => recordNav(url);
    win.location.replace = (url: string) => recordNav(url);
  } catch {}

  // 22. 修正 Happy DOM getComputedStyle 未將絕對字級關鍵字（如 medium）換算為像素值
  const origGetComputedStyle = win.getComputedStyle?.bind(win);
  if (origGetComputedStyle) {
    const FONT_SIZE_KW: Record<string, string> = {
      "xx-small": "9px",
      "x-small": "10px",
      small: "13px",
      medium: "16px",
      large: "18px",
      "x-large": "24px",
      "xx-large": "32px",
    };
    win.getComputedStyle = (...args: any[]) => {
      const cs = origGetComputedStyle(...args);
      if (!cs || typeof cs !== "object") return cs;
      return new Proxy(cs, {
        get(target, prop) {
          if (prop === "fontSize") {
            const raw = String(Reflect.get(target, prop, target) ?? "").trim().toLowerCase();
            return FONT_SIZE_KW[raw] ?? (raw || "16px");
          }
          if (prop === "getPropertyValue") {
            return (name: string) => {
              const val = target.getPropertyValue(name);
              if (name.toLowerCase() === "font-size") {
                const raw = String(val ?? "").trim().toLowerCase();
                return FONT_SIZE_KW[raw] ?? (raw || "16px");
              }
              return val;
            };
          }
          const val = Reflect.get(target, prop, target);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
    };
  }
}

// ── 抓取、渲染 ─────────────────────────────────────────────────
async function createRenderedWindow(
  targetUrl: string,
  jar: CookieJar,
  init: FetchInit = {},
): Promise<Window> {
  const res = await doFetch(targetUrl, init, jar);
  const finalUrl = res.url || targetUrl;
  const ctype = (res.headers.get("content-type") ?? "text/html").toLowerCase();

  if (!/html|xml|^text\/|json|javascript/.test(ctype)) {
    await res.body?.cancel();
    throw new Error(`不支援的內容類型: ${ctype}`);
  }

  let html = await decodeBody(res);
  let preloadedScripts: string[] = [];
  if (/html|xml/.test(ctype)) {
    const inlined = await inlineScripts(html, finalUrl, jar);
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
      enableIframePageLoading: true,
      handleDisabledFileLoadingAsSuccess: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
    },
  } as any);


  win.addEventListener("error", (e: any) =>
    console.error("[頁面報錯]:", e.message, e.error)
  );
  win.console.error = (...args: unknown[]) => console.error("[Console錯誤]:", ...args);

  installMocks(win, jar);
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
    win.dispatchEvent(new win.Event("resize"));
  } catch {}
  if ((win as any).__hasInfiniteScroll) await triggerScrollLoad(win);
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
      el.checked = vals.includes(el.value || "on");
    } else if (type === "select-multiple") {
      for (const o of Array.from(el.options) as any[]) o.selected = vals.includes(o.value);
    } else if (fields.has(el.name)) {
      el.value = vals[0];
    }
  });
}

function isClickable(el: Element): boolean {
  if (el.hasAttribute("data-has-click")) {
    if (
      (el.textContent ?? "").trim().length > 60 ||
      el.querySelector("a, button, input, form")
    ) {
      return false;
    }
  }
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
  const frames = safeQSA<any>(win.document, "iframe", win);
  return [win.document, ...frames.map((f: any) => f.contentDocument).filter(Boolean)];
}

function findInDocs(win: Window, sel: string): Element | null {
  for (const d of allDocs(win)) {
    const el = safeQSA<Element>(d, sel, win)[0];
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

  const formWin = (form.ownerDocument.defaultView as any) || win;
  const notCanceled = form.dispatchEvent(
    new formWin.Event("submit", { bubbles: true, cancelable: true }),
  );
  await waitSettled(win);

  const jar = jarFor(sid);

  // 若表單的 JS submit 監聽器呼叫了 location.assign / replace，直接跟隨跳轉
  const jsNavUrl = (win as any).__pendingNavUrl;
  if (jsNavUrl) {
    delete (win as any).__pendingNavUrl;
    const next = await createRenderedWindow(jsNavUrl, jar);
    await setSession(sid, next);
    return next;
  }

  const action = form.getAttribute("action")?.trim() ?? "";
if (/^javascript:/i.test(action)) return win;
if (!notCanceled && !action) return win;


  const loc = form.ownerDocument.location?.href ?? "";
  const formBaseUrl = /^https?:/i.test(loc) ? loc : win.location.href;
  const actionUrl = new URL(action || formBaseUrl, formBaseUrl);
  if (!/^https?:$/.test(actionUrl.protocol)) return win;

  const method = (form.getAttribute("method") ?? "get").toLowerCase();
  let next: Window;
  if (method === "post") {
    next = await createRenderedWindow(actionUrl.href, jar, {
      method: "POST",
      body: fields.toString(),
    });
  } else {
    actionUrl.search = fields.toString();
    next = await createRenderedWindow(actionUrl.href, jar);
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
    for (const e of safeQSA<Element>(d, "[data-proxy-id], [data-proxy-form]", win)) {
      e.removeAttribute("data-proxy-id");
      e.removeAttribute("data-proxy-form");
    }
    for (const f of safeQSA<Element>(d, "form", win)) {
      f.setAttribute("data-proxy-form", String(formCounter++));
    }
    for (const el of safeQSA<Element>(d, CLICKABLE, win).filter(isClickable)) {
      el.setAttribute("data-proxy-id", String(clickCounter++));
    }
  }

  let cloneDoc: Document | null = null;
  try {
    cloneDoc = (
      typeof doc.cloneNode === "function"
        ? doc.cloneNode(true)
        : (win as any).__safeCloneNode?.call(doc, true)
    ) as Document;
  } catch {
    cloneDoc = null;
  }
  if (!cloneDoc || typeof cloneDoc.createElement !== "function") {
    return text(`[無法渲染頁面文件: ${win.location.href}（可能受反爬腳本修改 DOM）]`, 502);
  }
  const baseUrl = win.location.href;

  const anchorEl = safeQSA<Element>(cloneDoc, "[data-scroll-anchor]", win)[0];
  if (anchorEl) {
    const p = cloneDoc.createElement("p");
    const a = cloneDoc.createElement("a");
    a.setAttribute("id", "__more");
    a.setAttribute("name", "__more");
    a.textContent = "── ▼ 新載入內容 ──";
    p.appendChild(a);
    anchorEl.before(p);
  }


  // 0. 展開 <iframe> 內部文件（讓終端機瀏覽器也能直接看到並操作框架內的動態內容）
  const origIframes = safeQSA<any>(doc, "iframe", win);
  const cloneIframes = safeQSA<any>(cloneDoc, "iframe", win);
  origIframes.forEach((origFrame, idx) => {
    const target = cloneIframes[idx];
    if (!target) return;

    const frameDoc = origFrame.contentDocument;
    const frameBodyHtml = frameDoc?.body?.innerHTML?.trim();
    const rawFrameUrl = origFrame.getAttribute("data-orig-src") || origFrame.src || "";
    let frameUrl = rawFrameUrl;
    if (rawFrameUrl) {
      try {
        frameUrl = new URL(rawFrameUrl, baseUrl).href;
      } catch {}
    }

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
      link.setAttribute("data-proxy-internal", "1");
      link.href = `/?__sid=${sid}&url=${encodeURIComponent(frameUrl)}`;
      link.textContent = `[內嵌框架: ${origFrame.title || frameUrl}]`;
      target.replaceWith(link);
    } else {
      target.remove();
    }
  });

  // 1. 超連結
  for (const a of safeQSA<Element>(cloneDoc, "a[href]", win)) {
    if (a.hasAttribute("data-proxy-internal")) {
      a.removeAttribute("data-proxy-internal");
      continue;
    }
    const raw = (a.getAttribute("href") ?? "").trim();
    if (!raw || raw.startsWith("#") || /^(javascript|mailto|tel|data|blob):/i.test(raw)) continue;
    try {
      const abs = new URL(raw, baseUrl);
      if (!/^https?:$/.test(abs.protocol)) continue;
      a.setAttribute("href", `/?__sid=${sid}&url=${encodeURIComponent(abs.href)}`);
    } catch {}
  }

  // 2. 表單
  for (const form of safeQSA<Element>(cloneDoc, "form[data-proxy-form]", win)) {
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
    form.prepend(
      mkHidden("__sid", sid),
      mkHidden("__form", form.getAttribute("data-proxy-form")!),
    );
  }

  // 3. 按鈕 → 實體連結
  for (const el of safeQSA<Element>(cloneDoc, "[data-proxy-id]", win)) {
    const id = el.getAttribute("data-proxy-id")!;
    const link = cloneDoc.createElement("a");
    link.setAttribute("href", `/?__sid=${sid}&__click=${id}`);

    const temp = el.cloneNode(true) as HTMLElement;
    for (const s of safeQSA<Element>(temp, "style, script", win)) s.remove();

    const label = (
      temp.textContent?.trim() ||
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      el.getAttribute("value") ||
      "點擊"
    ).replace(/\s+/g, " ");

    link.textContent = `[⚡${label}]`;
    el.replaceWith(link);
  }
  
function parseSvgPx(val: string | null): number | null {
  if (!val) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/i.exec(val);
  return m ? Number(m[1]) : null;
}

function isDecorativeSvg(svg: Element): boolean {
  if ((svg.getAttribute("aria-hidden") ?? "").trim().toLowerCase() === "true") {
    return true;
  }
  const role = (svg.getAttribute("role") ?? "").trim().toLowerCase();
  if (role === "presentation" || role === "none") {
    return true;
  }

  let w = parseSvgPx(svg.getAttribute("width"));
  let h = parseSvgPx(svg.getAttribute("height"));
  const style = svg.getAttribute("style") ?? "";
  if (w === null) {
    const m = /(?:^|;)\s*width\s*:\s*([^;]+)/i.exec(style);
    if (m) w = parseSvgPx(m[1]);
  }
  if (h === null) {
    const m = /(?:^|;)\s*height\s*:\s*([^;]+)/i.exec(style);
    if (m) h = parseSvgPx(m[1]);
  }
  if (w === null && h === null) {
    const vb = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/);
    if (vb.length === 4) {
      const vw = Number(vb[2]);
      const vh = Number(vb[3]);
      if (!Number.isNaN(vw) && !Number.isNaN(vh)) {
        w = vw;
        h = vh;
      }
    }
  }

  return (w !== null && w < MIN_SVG_SIZE_PX) || (h !== null && h < MIN_SVG_SIZE_PX);
}

    // 3.5 獨立 <svg> → 替換為可下載連結（避免無 CSS 時變成巨無霸圖示）
  const svgBlobs: string[] = [];
  for (const svg of safeQSA<Element>(cloneDoc, "svg", win)) {
    // 若 svg 位於已被轉成按鈕的元素內，會在按鈕處理時自動清理，這裡跳過
    if (svg.closest("[data-proxy-id]")) continue;
    if (!SVG_DETAIL && isDecorativeSvg(svg)) {
      svg.remove();
      continue;
    }

    // 補齊標準 xmlns 屬性，確保下載後的 .svg 檔案能被任何檢視器單獨開啟
    if (!svg.getAttribute("xmlns")) {
      svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    }

    const label = (
      svg.getAttribute("aria-label") ||
      svg.querySelector("title")?.textContent?.trim() ||
      svg.getAttribute("id") ||
      svg.getAttribute("class")?.split(/\s+/)[0] ||
      `graphic-${svgBlobs.length}`
    ).replace(/\s+/g, " ");

    const idx = svgBlobs.push(svg.outerHTML) - 1;
    const link = cloneDoc.createElement("a");
    link.setAttribute("href", `/?__sid=${sid}&__svg=${idx}`);
    link.textContent = `[svg文件:${label}]`;
    svg.replaceWith(link);
  }
  (win as any).__svgBlobs = svgBlobs;


  // 4. 合併清理腳本、樣式與隱藏元素（保留 aria-hidden 避免對話框開啟時誤刪整頁內容）
  for (const e of safeQSA<Element>(
    cloneDoc,
    'script, noscript, style, link[rel="stylesheet"], meta[charset], meta[http-equiv], [hidden], .modern-browser',
    win,
  )) {
    e.remove();
  }

  for (const el of safeQSA<Element>(cloneDoc, "[style]", win)) {
    if (/display\s*:\s*none/i.test(el.getAttribute("style") ?? "")) {
      el.remove();
    }
  }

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

  

  if ((win as any).__hasInfiniteScroll || typeof win.onscroll === "function") {
    const moreLink = cloneDoc.createElement("a");
    moreLink.setAttribute("href", `/?__sid=${sid}&__scroll=1`);
    moreLink.textContent = "[⚡向下捲動 / 載入更多]";
    const p = cloneDoc.createElement("p");
    p.appendChild(moreLink);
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
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "none" && fetchSite !== "same-origin") {
    return text("Forbidden", 403);
  }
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
      const hasScheme =
        /^[a-z][a-z0-9+.-]*:\/\//i.test(targetUrl) ||
        /^(javascript|data|mailto|tel|blob|about|vbscript|file):/i.test(targetUrl);
      if (!hasScheme) targetUrl = `https://${targetUrl}`;
      let u: URL;
      try {
        u = new URL(targetUrl);
      } catch {
        return text("網址格式錯誤", 400);
      }
      if (!/^https?:$/.test(u.protocol)) return text("只支援 http/https", 400);
      win = await createRenderedWindow(u.href, jarFor(sid));
      await setSession(sid, win);
    }

    if (!win) {
      return text(`Usage: http://127.0.0.1:${PORT}/?url=https://example.com`, 400);
    }

    const svgIdx = params.get("__svg");
    if (svgIdx !== null) {
      const blobs: string[] = (win as any).__svgBlobs ?? [];
      const svgContent = blobs[Number(svgIdx)];
      if (!svgContent) return text("SVG Not Found", 404);
      return new Response(svgContent, {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="page-svg-${svgIdx}.svg"`,
        },
      });
    }


    if (clickIdx !== null) {
      const el = findInDocs(win, `[data-proxy-id="${clickIdx}"]`) as HTMLElement | null;
      let jumpToMore = false;
      if (el) {
        const label = (el.textContent ?? "").trim();
        const isLoadMore =
          /load\s*more|show\s*more|載入更多|更多/i.test(label) ||
          el.classList.contains("load-more");
        const before = isLoadMore ? snapshotPopulatedBlocks(win) : null;

        el.click();
        await waitSettled(win, CLICK_SETTLE_TIMEOUT_MS);
        const jsNavUrl = (win as any).__pendingNavUrl;
        if (jsNavUrl) {
          delete (win as any).__pendingNavUrl;
          const next = await createRenderedWindow(jsNavUrl, jarFor(sid));
          await setSession(sid, next);
          return redirectToSession(sid);
        }
        if (isLoadMore) await triggerScrollLoad(win, false);
        if (before) jumpToMore = markFirstNewBlock(win, before);
      }
      return jumpToMore
        ? new Response(null, { status: 303, headers: { location: `/?__sid=${sid}#__more` } })
        : redirectToSession(sid);
    }

    if (params.get("__scroll") === "1") {
      const hasNew = await triggerScrollLoad(win, true);
      return hasNew
        ? new Response(null, { status: 303, headers: { location: `/?__sid=${sid}#__more` } })
        : redirectToSession(sid);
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
