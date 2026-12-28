#!/usr/bin/env node
/**
 * Theme readability audit.
 *
 * Renders every UI theme (UI_THEMES in web/src/app.js) on 32 screens (parent, kid,
 * grandparent and signed-out sessions on a throwaway local Mothership with a demo family),
 * in the native-app context (ph-standalone + capacitor-native), and checks:
 *   - text contrast against the pixels actually behind each line of text
 *     (a second screenshot with all text made transparent supplies the background,
 *     so gradients, glass, patterns and photos are measured, not guessed). Text under a
 *     modal, toast, sticky header or the dock is skipped; disabled controls and the
 *     PhoneHome logotype are exempt. A centered glow or a 4-way outline counts as a halo;
 *   - text smaller than 11px where Modern's is not, text clipped by its container,
 *     page-wide horizontal overflow, and tap targets a theme shrinks below Modern's size.
 *
 * Usage:
 *   node web/build.mjs
 *   node scripts/theme-audit.mjs [--engine webkit|chromium] [--themes a,b] [--screens x,y]
 *                                [--out dir] [--port 8811] [--viewport 390x844]
 *   node scripts/theme-audit.mjs --summarize-only --out dir   (rewrite summary.md)
 *
 * PW_MODULE=/abs/path/node_modules/playwright-core selects a Playwright whose browsers are
 * installed (WebKit must match the Playwright release). --engine chromium uses the Chrome channel.
 *
 * Output: <out>/<engine>/report.json, summary.md, and <theme>/<screen>.png screenshots.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { ROOT, api, seedDemoFamily, sleep, startServer, waitForFile } from "./lib/screenshot-session.mjs";

const args = parseArgs(process.argv.slice(2));
const require = createRequire(import.meta.url);
const PW_DIR = process.env.PW_MODULE || path.dirname(require.resolve("playwright-core/package.json"));
const pw = require(PW_DIR);
const { PNG } = require(path.join(PW_DIR, "lib", "utilsBundle"));

const ENGINE = args.engine || "webkit";
const PORT = Number(args.port || 8811);
const [VW, VH] = String(args.viewport || "390x844").split("x").map(Number);
const SCALE = 2;
const OUT = path.resolve(args.out || path.join(ROOT, "tmp", "theme-audit"), ENGINE);

const ALL_THEMES = parseThemes();
const THEMES = args.themes ? args.themes.split(",") : ALL_THEMES.map((t) => t.id);
const SCREEN_FILTER = args.screens ? new Set(args.screens.split(",")) : null;
/** --native: run as the iOS app does (Capacitor shell, CallKit, app-only UI such as the unlock card).
    The plugin is stubbed like app 1.0.2: no getPlusStatus, so every theme counts as unlocked. */
const NATIVE = Boolean(args.native);

/** Appended to the served app.js (a module) so the audit can paint call / PIN / toast states. */
const AUDIT_HOOK = `
;window.__phAudit = { state, render, paintCallLayer, setFlash, askParentPin };
`;

/** Freeze motion so geometry and pixels are stable between the two screenshots. */
const FREEZE_CSS = `
*, *::before, *::after {
  animation-duration: 1ms !important;
  animation-delay: -1ms !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0s !important;
  transition-delay: 0s !important;
  caret-color: transparent !important;
}
/* The host-license banner is being removed (free Mothership); keep it out of the measurements. */
.host-license-banner { display: none !important; }`;

/** Second pass: hide every glyph but keep every box, background and border. */
const HIDE_TEXT_CSS = `
*, *::before, *::after {
  color: transparent !important;
  -webkit-text-fill-color: transparent !important;
  text-shadow: none !important;
  -webkit-text-stroke-color: transparent !important;
  text-decoration-color: transparent !important;
}
input::placeholder, textarea::placeholder { color: transparent !important; -webkit-text-fill-color: transparent !important; }
[data-audit-gradtext] { background-image: none !important; }
`;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else out[key] = true;
  }
  return out;
}

function parseThemes() {
  const src = fs.readFileSync(path.join(ROOT, "web", "src", "app.js"), "utf8");
  const block = src.slice(src.indexOf("const UI_THEMES = ["), src.indexOf("];", src.indexOf("const UI_THEMES = [")));
  return [...block.matchAll(/\{\s*id:\s*"([^"]+)",\s*label:\s*"([^"]+)"/g)].map((m) => ({ id: m[1], label: m[2] }));
}

/* ───────────────────────── in-page collection ───────────────────────── */

/** Runs in the page. Returns text runs, form fields and tap targets with geometry and style. */
function collectInPage() {
  const vw = innerWidth;
  const vh = innerHeight;
  const items = [];
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TITLE", "OPTION"]);
  const EMOJI_ONLY = /^[\p{Extended_Pictographic}\p{Emoji_Component}\uFE0F\u200D\s·•|/–—-]+$/u;
  const opCache = new Map();
  const effOpacity = (el) => {
    if (!el) return 1;
    if (opCache.has(el)) return opCache.get(el);
    const v = (parseFloat(getComputedStyle(el).opacity) || 0) * effOpacity(el.parentElement);
    opCache.set(el, v);
    return v;
  };
  const pathOf = (el) => {
    const parts = [];
    for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) {
      let s = e.tagName.toLowerCase();
      if (e.id) {
        parts.unshift(`${s}#${e.id}`);
        break;
      }
      const cls = [...e.classList].filter((c) => !/^(on|is-|has-)/.test(c)).slice(0, 2).join(".");
      if (cls) s += `.${cls}`;
      parts.unshift(s);
    }
    return parts.join(" > ");
  };
  /** Visible region after every overflow-clipping ancestor (hidden/clip only, not scrollers). */
  const clipBox = (el) => {
    let box = { x: 0, y: 0, r: vw, b: vh };
    let scroller = false;
    for (let e = el.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      const ox = cs.overflowX;
      const oy = cs.overflowY;
      const clipsX = ox !== "visible";
      const clipsY = oy !== "visible";
      if (!clipsX && !clipsY) continue;
      if (/(auto|scroll)/.test(ox + oy)) scroller = true;
      const r = e.getBoundingClientRect();
      if (clipsX) box = { ...box, x: Math.max(box.x, r.left), r: Math.min(box.r, r.right) };
      if (clipsY) box = { ...box, y: Math.max(box.y, r.top), b: Math.min(box.b, r.bottom) };
    }
    return { box, scroller };
  };
  const isLarge = (px, w) => px >= 24 || (px >= 18.66 && w >= 700);
  // Toasts ignore pointer events, so hit-testing sees through them. Let them occlude.
  const overlays = [...document.querySelectorAll(".flash-toast, .ptr-pill")];
  const prevPe = overlays.map((o) => o.style.pointerEvents);
  overlays.forEach((o) => (o.style.pointerEvents = "auto"));

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const raw = node.textContent || "";
    if (!raw.trim() || EMOJI_ONLY.test(raw)) continue;
    const el = node.parentElement;
    if (!el || SKIP.has(el.tagName) || el.closest("svg, [aria-hidden='true'] svg")) continue;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const op = effOpacity(el);
    if (op < 0.04) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const all = [...range.getClientRects()].filter((r) => r.width > 1.5 && r.height > 4);
    if (!all.length) continue;
    // WCAG exempts logotypes, but a PhoneHome wordmark half that vanishes into a theme's page
    // still looks broken: hold it to the large-text bar (3:1). Disabled controls stay exempt.
    const logo = Boolean(el.closest(".wordmark, .home-wordmark, .brand, .parent-legal-brand, .ms-op-wordmark"));
    if (el.closest("button:disabled, [aria-disabled='true'], fieldset:disabled, option")) continue;
    const { box, scroller } = clipBox(el);
    let clippedPx = 0;
    const rects = [];
    for (const r0 of all) {
      // Hit-test five points: text under a modal, sticky header or the dock is not on screen.
      const pts = [
        [0.5, 0.5],
        [0.2, 0.3],
        [0.8, 0.3],
        [0.2, 0.7],
        [0.8, 0.7],
      ];
      let hidden = 0;
      for (const [fx, fy] of pts) {
        const px = r0.left + r0.width * fx;
        const py = r0.top + r0.height * fy;
        if (px < 0 || py < 0 || px >= vw || py >= vh) {
          hidden++;
          continue;
        }
        const hit = document.elementFromPoint(px, py);
        if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) hidden++;
      }
      if (hidden >= 3) continue;
      const r = r0;
      const x = Math.max(r.left, box.x, 0);
      const y = Math.max(r.top, box.y, 0);
      const rr = Math.min(r.right, box.r, vw);
      const bb = Math.min(r.bottom, box.b, vh);
      // Clipped by a non-scrolling ancestor while on screen = cut-off text.
      if (!scroller && r.top >= 0 && r.bottom <= vh) {
        clippedPx = Math.max(clippedPx, r.right - Math.min(r.right, box.r), Math.max(r.left, box.x) - r.left);
        clippedPx = Math.max(clippedPx, r.bottom - Math.min(r.bottom, box.b));
      }
      if (rr - x > 1.5 && bb - y > 4) rects.push({ x, y, w: rr - x, h: bb - y });
    }
    if (!rects.length) continue;
    // sr-only / visually-hidden: 1px clip boxes.
    const er = el.getBoundingClientRect();
    if (er.width <= 2 && er.height <= 2) continue;
    const cs = getComputedStyle(el);
    const bgClip = cs.webkitBackgroundClip || cs.backgroundClip || "";
    const gradText = /text/.test(bgClip) && cs.backgroundImage !== "none";
    if (gradText) el.setAttribute("data-audit-gradtext", "");
    const fs = parseFloat(cs.fontSize);
    const fw = parseInt(cs.fontWeight, 10) || 400;
    items.push({
      kind: "text",
      text: raw.trim().replace(/\s+/g, " ").slice(0, 70),
      path: pathOf(el),
      rects,
      color: cs.color,
      fill: cs.webkitTextFillColor || "",
      gradText,
      opacity: op,
      fontSize: fs,
      fontWeight: fw,
      large: logo || isLarge(fs, fw),
      logo,
      family: cs.fontFamily.split(",")[0].replace(/["']/g, "").trim(),
      shadow: cs.textShadow,
      stroke: parseFloat(cs.webkitTextStrokeWidth) || 0,
      strokeColor: cs.webkitTextStrokeColor || "",
      clippedPx: Math.round(clippedPx),
      ellipsis: cs.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1,
    });
  }

  for (const el of document.querySelectorAll(
    "input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]):not([type=file]):not([type=submit]):not([type=button]), textarea, select"
  )) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8 || r.bottom < 0 || r.top > vh) continue;
    if (el.disabled) continue;
    const hit = document.elementFromPoint(r.left + r.width / 2, Math.min(vh - 1, r.top + r.height / 2));
    if (!hit || !(hit === el || el.contains(hit) || hit.contains(el) || hit.tagName === "LABEL")) continue;
    const cs = getComputedStyle(el);
    const isSelect = el.tagName === "SELECT";
    const value = isSelect ? el.selectedOptions?.[0]?.textContent || "" : el.value;
    let color = cs.color;
    let kind = "field";
    let text = value;
    if (!value) {
      if (!el.placeholder) continue;
      color = getComputedStyle(el, "::placeholder").color;
      kind = "placeholder";
      text = el.placeholder;
    }
    const pl = parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth);
    const pr = parseFloat(cs.paddingRight) + parseFloat(cs.borderRightWidth);
    const fs = parseFloat(cs.fontSize);
    const h = Math.min(r.height, fs * 1.3);
    const y = Math.max(0, r.top + (r.height - h) / 2);
    const w = Math.min(r.width - pl - pr, Math.max(fs * 0.55 * text.length, 12));
    if (w < 4) continue;
    items.push({
      kind,
      text: text.slice(0, 70),
      path: pathOf(el),
      rects: [{ x: r.left + pl, y, w, h: Math.min(h, vh - y) }],
      color,
      fill: "",
      gradText: false,
      opacity: effOpacity(el),
      fontSize: fs,
      fontWeight: parseInt(cs.fontWeight, 10) || 400,
      large: isLarge(fs, parseInt(cs.fontWeight, 10) || 400),
      family: cs.fontFamily.split(",")[0].replace(/["']/g, "").trim(),
      shadow: "none",
      stroke: 0,
      strokeColor: "",
      clippedPx: 0,
      ellipsis: false,
    });
  }

  const targets = [];
  const seen = new Map();
  for (const el of document.querySelectorAll(
    "button, a[href], [role=button], input:not([type=hidden]), select, textarea, summary, label.toggle, [data-nav]"
  )) {
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
    const key = el.id
      ? `#${el.id}`
      : `${pathOf(el)}|${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 24)}`;
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    targets.push({ key: n > 1 ? `${key}~${n}` : key, w: Math.round(r.width), h: Math.round(r.height) });
  }

  overlays.forEach((o, i) => (o.style.pointerEvents = prevPe[i]));
  const overflowX = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - vw;
  return { items, targets, overflowX: overflowX > 1 ? overflowX : 0, title: document.title };
}

/* ───────────────────────── pixel math ───────────────────────── */

function parseColor(str) {
  if (!str) return null;
  const m = str.match(/rgba?\(([^)]+)\)/);
  if (m) {
    const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  }
  const c = str.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/);
  if (c) return { r: +c[1] * 255, g: +c[2] * 255, b: +c[3] * 255, a: c[4] === undefined ? 1 : +c[4] };
  return null;
}

const lin = (c) => {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const lum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const ratio = (l1, l2) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

function pct(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))];
}

/** Parse "rgb(0, 0, 0) 1px 1px 0px, ..." into shadows. */
function parseShadows(s) {
  if (!s || s === "none") return [];
  const parts = s.split(/,(?![^(]*\))/);
  return parts
    .map((p) => {
      const color = parseColor(p);
      const nums = p.replace(/rgba?\([^)]*\)|color\([^)]*\)/, "").trim().split(/\s+/).map(parseFloat).filter((n) => !Number.isNaN(n));
      return color ? { color, x: nums[0] || 0, y: nums[1] || 0, blur: nums[2] || 0 } : null;
    })
    .filter(Boolean);
}

function analyze(collected, png) {
  const { width, height, data } = png;
  const results = [];
  for (const it of collected.items) {
    const fg = parseColor(it.fill && !/rgba?\(0, 0, 0, 0\)/.test(it.fill) ? it.fill : it.color);
    if (!fg) continue;
    const alpha = Math.max(0, Math.min(1, fg.a * it.opacity));
    const ratios = [];
    const bgs = [];
    for (const r of it.rects) {
      const x0 = Math.floor(r.x * SCALE);
      const y0 = Math.floor(r.y * SCALE);
      const x1 = Math.min(width - 1, Math.ceil((r.x + r.w) * SCALE) - 1);
      const y1 = Math.min(height - 1, Math.ceil((r.y + r.h) * SCALE) - 1);
      const step = Math.max(1, Math.floor(Math.min(x1 - x0, y1 - y0) / 10));
      for (let y = y0; y <= y1; y += step) {
        for (let x = x0; x <= x1; x += step) {
          const i = (y * width + x) * 4;
          const br = data[i];
          const bg = data[i + 1];
          const bb = data[i + 2];
          const fr = fg.r * alpha + br * (1 - alpha);
          const fgc = fg.g * alpha + bg * (1 - alpha);
          const fb = fg.b * alpha + bb * (1 - alpha);
          const lb = lum(br, bg, bb);
          ratios.push(ratio(lum(fr, fgc, fb), lb));
          if (bgs.length < 400) bgs.push([lb, br, bg, bb]);
        }
      }
    }
    if (!ratios.length) continue;
    bgs.sort((a, b) => a[0] - b[0]);
    const mid = bgs[Math.floor(bgs.length / 2)];
    const hex = (v) => Math.round(v).toString(16).padStart(2, "0");
    const bgHex = mid ? `#${hex(mid[1])}${hex(mid[2])}${hex(mid[3])}` : "";
    ratios.sort((a, b) => a - b);
    const p10 = pct(ratios, 0.1);
    const p50 = pct(ratios, 0.5);
    const need = it.large ? 3 : 4.5;
    // A tight, opaque, high-contrast halo keeps glyphs legible on any background: a centered
    // glow, or an outline drawn in at least four directions. A one-way drop shadow does not count.
    const strong = parseShadows(it.shadow).filter(
      (s) => s.blur <= 2 && s.color.a >= 0.7 && ratio(lum(fg.r, fg.g, fg.b), lum(s.color.r, s.color.g, s.color.b)) >= 4.5
    );
    const centered = strong.some((s) => Math.abs(s.x) <= 0.5 && Math.abs(s.y) <= 0.5);
    const dirs = new Set(strong.map((s) => `${Math.sign(s.x)},${Math.sign(s.y)}`));
    const halo =
      centered ||
      (strong.length >= 4 && dirs.size >= 4) ||
      (it.stroke >= 1 &&
        (() => {
          const sc = parseColor(it.strokeColor);
          return sc && sc.a >= 0.7 && ratio(lum(fg.r, fg.g, fg.b), lum(sc.r, sc.g, sc.b)) >= 4.5;
        })());
    let status = "pass";
    if (p50 < need) status = "fail";
    else if (p10 < need) status = "warn";
    if (status !== "pass" && halo) status = "halo";
    if (it.gradText) status = "manual";
    results.push({
      ...it,
      rects: undefined,
      box: it.rects[0],
      bg: bgHex,
      p10: +p10.toFixed(2),
      p50: +p50.toFixed(2),
      need,
      status,
    });
  }
  return results;
}

/* ───────────────────────── sessions + screens ───────────────────────── */

async function loginSession(base, username, password) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const sid = res.headers.get("set-cookie")?.match(/kl_session=([^;]+)/)?.[1];
  if (!res.ok || !sid) throw new Error(`login ${username} failed: ${res.status} ${await res.text()}`);
  return sid;
}

async function newPage(browser, base, { session, theme }) {
  const context = await browser.newContext({
    viewport: { width: VW, height: VH },
    deviceScaleFactor: SCALE,
    colorScheme: "dark",
    reducedMotion: "reduce",
    hasTouch: true,
    isMobile: ENGINE !== "webkit" ? true : undefined,
  });
  if (session) {
    await context.addCookies([{ name: "kl_session", value: session, domain: "127.0.0.1", path: "/" }]);
  }
  await context.route(/\/app\.js(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    let body = (await res.text()) + AUDIT_HOOK;
    // The audit serves the app from 127.0.0.1, which the native boot treats as the app's bundled
    // copy (and asks the shell to reload into the Mothership). Here it is the Mothership.
    if (NATIVE) body = body.replace('return host === "localhost" || host === "127.0.0.1" || host === "";', 'return host === "";');
    await route.fulfill({ response: res, body, headers: { ...res.headers(), "content-length": String(Buffer.byteLength(body)) } });
  });
  await context.addInitScript(
    ({ sid, theme, native }) => {
      try {
        localStorage.clear();
        if (sid) localStorage.setItem("kl_session", sid);
        localStorage.setItem("kl_tutorial_v9", "1");
        localStorage.setItem("kl_how_it_works_install_v1", "1");
        localStorage.setItem("kl_setup_dismissed_v1", "1");
        localStorage.setItem("kl_nav", "phone");
        localStorage.setItem("ph_app_handoff_dismissed", "1");
        localStorage.setItem("ph_ios_app_banner_dismissed_at", String(Date.now()));
        localStorage.setItem("kl_approve_banner_dismissed", "1");
        localStorage.setItem("kl_invite_banner_dismissed", "1");
        localStorage.setItem("kl_grow_circle_dismiss_v1", "1");
        localStorage.setItem("kl_ui_theme", theme);
      } catch {
        /* ignore */
      }
      if (native) {
        const kit = new Proxy(
          {},
          {
            get: (_t, prop) => {
              if (prop === "then") return undefined;
              if (prop === "getMothershipUrl") return async () => ({ url: location.origin });
              if (prop === "getOnboarding") return async () => ({ howItWorksDone: true });
              if (prop === "hasSavedLogin") return async () => ({ saved: false });
              if (prop === "getPlusStatus")
                return async () => {
                  throw new Error("getPlusStatus not implemented");
                };
              return async () => ({});
            },
          }
        );
        window.Capacitor = {
          isNativePlatform: () => true,
          getPlatform: () => "ios",
          isPluginAvailable: () => true,
          Plugins: new Proxy({}, { get: (_t, prop) => (prop === "then" ? undefined : kit) }),
        };
        return;
      }
      // The native shell runs with ph-standalone (solid sheets, no glass): emulate it.
      const mm = window.matchMedia.bind(window);
      window.matchMedia = (q) =>
        /display-mode:\s*standalone/.test(q)
          ? {
              matches: true,
              media: q,
              onchange: null,
              addEventListener() {},
              removeEventListener() {},
              addListener() {},
              removeListener() {},
              dispatchEvent() {
                return false;
              },
            }
          : mm(q);
      document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.classList.add("capacitor-native", "ph-standalone");
      });
    },
    { sid: session || "", theme, native: NATIVE }
  );
  const page = await context.newPage();
  page.on("pageerror", (err) => console.error(`  pageerror [${theme}]: ${err.message}`));
  await page.goto(base, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.addStyleTag({ content: FREEZE_CSS });
  return { context, page };
}

async function settle(page, ms = 450) {
  await sleep(ms);
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
}

async function nav(page, id) {
  const sel = `.dock [data-nav="${id}"]`;
  await page.waitForSelector(sel, { timeout: 15000 });
  await page.click(sel);
  await settle(page, 700);
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function openSection(page, secId) {
  await nav(page, "controls");
  const open = await page.$(`#${secId}.is-open`);
  if (!open) {
    const t = await page.$(`#${secId}-toggle`);
    if (!t) throw new Error(`no #${secId}-toggle`);
    await t.scrollIntoViewIfNeeded();
    await t.click();
    await settle(page, 600);
  }
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    const top = el.getBoundingClientRect().top + window.scrollY - 64;
    window.scrollTo(0, Math.max(0, top));
  }, secId);
  await settle(page, 400);
}

/** Parent's category chips: one section pinned over the page (how the app is mostly used). */
async function openCategory(page, secId) {
  await nav(page, "controls");
  const chip = await page.$(`.parent-jump a[href="#${secId}"]`);
  if (!chip) throw new Error(`no category chip for #${secId}`);
  await chip.scrollIntoViewIfNeeded();
  await chip.click();
  await settle(page, 700);
}

async function fakeCall(page, status) {
  await page.evaluate((status) => {
    const a = window.__phAudit;
    const s = a.state;
    const me = s.activeLineId;
    const other =
      (s.directory || []).find((d) => d.id !== me && /Eleanor|Grandma/i.test(d.name || "")) ||
      (s.directory || []).find((d) => d.id !== me);
    if (!other) throw new Error("no directory peer for the fake call");
    s.call =
      status === "incoming"
        ? { callId: "audit-call", status, fromLineId: other.id, toLineId: me }
        : { callId: "audit-call", status, fromLineId: me, toLineId: other.id };
    s.callStartedAt = status === "active" ? Date.now() - 83_000 : 0;
    s.iceState = status === "active" ? "connected" : "";
    a.paintCallLayer();
  }, status);
  await settle(page, 600);
}

/** Open one of the app's full-page views (state.screen), as its own buttons do. */
async function view(page, name, extra = {}) {
  await nav(page, "phone");
  await page.evaluate(
    ({ name, extra }) => {
      const a = window.__phAudit;
      Object.assign(a.state, extra);
      a.state.screen = name;
      a.render();
    },
    { name, extra }
  );
  await settle(page, 900);
  await page.evaluate(() => window.scrollTo(0, 0));
}

const PARENT_SCREENS = [
  { id: "home", run: (p) => nav(p, "phone") },
  { id: "activity", run: (p) => nav(p, "activity") },
  { id: "voicemail", run: (p) => nav(p, "voicemail") },
  { id: "parent", run: (p) => nav(p, "controls") },
  { id: "parent-themes", run: (p) => openSection(p, "parent-themes") },
  { id: "parent-a11y", run: (p) => openSection(p, "parent-a11y") },
  {
    id: "parent-kids",
    run: async (p) => {
      await openSection(p, "parent-kids");
      await p.fill("#add-kid-name", "Maya").catch(() => {});
    },
  },
  { id: "parent-hours", run: (p) => openSection(p, "parent-hours") },
  { id: "parent-line", run: (p) => openSection(p, "parent-line") },
  { id: "parent-account", run: (p) => openSection(p, "parent-account") },
  { id: "chip-themes", run: (p) => openCategory(p, "parent-themes") },
  { id: "chip-kids", run: (p) => openCategory(p, "parent-kids") },
  { id: "chip-ata", run: (p) => openCategory(p, "parent-ata") },
  { id: "chip-a11y", run: (p) => openCategory(p, "parent-a11y") },
  { id: "chip-people", run: (p) => openCategory(p, "parent-people") },
  { id: "parent-people", run: (p) => openSection(p, "parent-people") },
  { id: "parent-grandparents", run: (p) => openSection(p, "parent-grandparents") },
  { id: "parent-pin", run: (p) => openSection(p, "parent-pin") },
  { id: "parent-ata", run: (p) => openSection(p, "parent-ata") },
  { id: "parent-help", run: (p) => openSection(p, "parent-help") },
  { id: "invite", run: (p) => view(p, "invite") },
  { id: "add-contact", run: (p) => view(p, "add-contact") },
  { id: "manage-contacts", run: (p) => view(p, "manage-contacts") },
  { id: "quiet", run: (p) => view(p, "quiet") },
  { id: "profile", run: (p) => view(p, "profile") },
  { id: "setup", run: (p) => view(p, "setup") },
  {
    id: "toast",
    run: async (p) => {
      await nav(p, "phone");
      await p.evaluate(() => window.__phAudit.setFlash("Quiet Time is on until 7:00 AM", "ok"));
      await settle(p, 500);
    },
  },
  {
    id: "toast-error",
    run: async (p) => {
      await nav(p, "phone");
      await p.evaluate(() => window.__phAudit.setFlash("Could not reach the Mothership. Check Wi-Fi.", "error"));
      await settle(p, 500);
    },
  },
  {
    id: "pin-modal",
    run: async (p) => {
      await nav(p, "phone");
      await p.evaluate(() => {
        void window.__phAudit.askParentPin("Unlock Parent");
      });
      await settle(p, 600);
    },
  },
  {
    id: "call-incoming",
    run: async (p) => {
      await nav(p, "phone");
      await fakeCall(p, "incoming");
    },
  },
  {
    id: "call-active",
    run: async (p) => {
      await nav(p, "phone");
      await fakeCall(p, "active");
    },
  },
  {
    id: "call-treehouse",
    run: async (p) => {
      await nav(p, "phone");
      await p.evaluate(() => {
        const a = window.__phAudit;
        const s = a.state;
        const me = s.activeLineId;
        const others = (s.directory || []).filter((d) => d.id !== me).slice(0, 2).map((d) => d.id);
        s.group = { roomId: "audit-room", status: "active", playRoom: true, hostLineId: others[0], members: [me, ...others], invited: [] };
        s.callStartedAt = Date.now() - 125_000;
        a.paintCallLayer();
      });
      await settle(p, 600);
    },
  },
];

const KID_SCREENS = [
  { id: "kid-home", run: (p) => nav(p, "phone") },
  { id: "kid-activity", run: (p) => nav(p, "activity") },
  { id: "kid-profile", run: (p) => view(p, "profile") },
];

const GP_SCREENS = [
  { id: "gp-home", run: async (p) => settle(p, 600) },
  {
    id: "gp-settings",
    run: async (p) => {
      if (await p.$('.dock [data-nav="controls"]')) await nav(p, "controls");
      else {
        await p.evaluate(() => {
          const a = window.__phAudit;
          a.state.nav = "controls";
          a.render();
        });
        await settle(p, 800);
      }
    },
  },
];

const LOGGED_OUT_SCREENS = [
  { id: "signed-out", run: async (p) => settle(p, 600) },
  {
    id: "sign-in",
    run: async (p) => {
      await p.evaluate(() => {
        const a = window.__phAudit;
        a.state.screen = "returning";
        a.render();
      });
      await settle(p, 800);
    },
  },
];

/* ───────────────────────── capture ───────────────────────── */

async function captureScreen(page, theme, screen) {
  const dir = path.join(OUT, theme);
  fs.mkdirSync(dir, { recursive: true });
  const shot = path.join(dir, `${screen}.png`);
  await page.screenshot({ path: shot, animations: "disabled", caret: "hide" });
  const collected = await page.evaluate(collectInPage);
  const hide = await page.addStyleTag({ content: HIDE_TEXT_CSS });
  await sleep(60);
  const buf = await page.screenshot({ animations: "disabled", caret: "hide" });
  await hide.evaluate((el) => el.remove());
  await page.evaluate(() => document.querySelectorAll("[data-audit-gradtext]").forEach((e) => e.removeAttribute("data-audit-gradtext")));
  const png = PNG.sync.read(buf);
  const results = analyze(collected, png);
  return { shot: path.relative(OUT, shot), results, targets: collected.targets, overflowX: collected.overflowX };
}

async function runGroup(browser, base, { theme, session, screens, label }) {
  const out = {};
  const list = screens.filter((s) => !SCREEN_FILTER || SCREEN_FILTER.has(s.id));
  if (!list.length) return out;
  const { context, page } = await newPage(browser, base, { session, theme });
  try {
    await page
      .waitForFunction(
        () => document.querySelector(".dock") || document.querySelector("#splash-root, .auth-sheet, .welcome-sheet, #app"),
        { timeout: 30000 }
      )
      .catch(() => {});
    await settle(page, 1200);
    for (const s of list) {
      try {
        // Close leftovers (PIN modal, call layer, toast) from the previous screen.
        await page.evaluate(() => {
          const a = window.__phAudit;
          if (!a) return;
          if (a.state.call || a.state.group) {
            a.state.call = null;
            a.state.group = null;
            a.paintCallLayer();
          }
          document.querySelectorAll(".pin-modal, .pin-modal-backdrop, .modal-backdrop").forEach((m) => m.remove());
          if (a.state.parentCatFilter) {
            a.state.parentCatFilter = "";
            a.render();
          }
          if (a.state.user && a.state.screen && a.state.screen !== "home") {
            a.state.screen = "home";
            a.render();
          }
        });
        await s.run(page);
        out[s.id] = await captureScreen(page, theme, s.id);
      } catch (err) {
        out[s.id] = { error: String(err.message || err).split("\n")[0] };
        console.error(`  ${theme}/${s.id} (${label}): ${out[s.id].error}`);
      }
    }
  } finally {
    await context.close();
  }
  return out;
}

function summarize(report) {
  const modern = report.themes.modern || {};
  const key = (sid, r) => `${sid}|${r.path}|${r.text}`;
  const modernIdx = new Map();
  for (const [sid, sc] of Object.entries(modern)) for (const r of sc.results || []) modernIdx.set(key(sid, r), r);
  const lines = [`# Theme audit — ${ENGINE} ${VW}×${VH} — ${report.at}`, ""];
  lines.push(
    "Counts are distinct text runs (deduped across screens). *Theme* = not failing in Modern; *Shared* = Modern fails it too.",
    "",
    "| Theme | Theme fails | Theme warns | Shared fails | Tiny (<11px, smaller than Modern) | Clipped | Sideways scroll | Shrunk targets |",
    "|---|---:|---:|---:|---:|---:|---:|---:|"
  );
  const detail = [];
  for (const theme of Object.keys(report.themes)) {
    const screens = report.themes[theme];
    const groups = new Map();
    const add = (cat, r, sid, extra = "") => {
      const k = `${cat}|${r.path}|${r.text}`;
      const g = groups.get(k) || { cat, r, screens: [], extra };
      if (!g.screens.includes(sid)) g.screens.push(sid);
      if (r.p50 < g.r.p50) g.r = r;
      groups.set(k, g);
    };
    const misc = [];
    let shrunk = 0;
    let overflow = 0;
    for (const [sid, sc] of Object.entries(screens)) {
      if (sc.error) {
        misc.push(`- **${sid}**: error — ${sc.error}`);
        continue;
      }
      if (sc.overflowX) {
        overflow++;
        misc.push(`- **${sid}**: page scrolls sideways by ${sc.overflowX}px`);
      }
      for (const r of sc.results) {
        const m = modernIdx.get(key(sid, r));
        if (r.status === "fail" || r.status === "warn") {
          const shared = theme !== "modern" && m && (m.status === "fail" || m.status === "warn");
          if (r.status === "warn" && r.p10 >= r.need * 0.8) continue; // mild gradient dip
          add(shared ? `shared-${r.status}` : r.status, r, sid);
        }
        if (r.kind === "text" && r.fontSize < 11 && !(m && m.fontSize <= r.fontSize + 0.25) && theme !== "modern") add("tiny", r, sid);
        if (r.clippedPx > 3 && !(m && m.clippedPx > 3)) add("clipped", r, sid);
      }
      const base = modern[sid];
      if (theme !== "modern" && base?.targets) {
        const ref = new Map(base.targets.map((t) => [t.key, t]));
        for (const t of sc.targets) {
          const m = ref.get(t.key);
          if (!m) continue;
          const was = Math.min(m.w, m.h);
          const now = Math.min(t.w, t.h);
          if (was >= 40 && now < 40 && now < was - 4) {
            shrunk++;
            misc.push(`- **${sid}** tap target \`${t.key}\` shrank ${m.w}×${m.h} → ${t.w}×${t.h}`);
          }
        }
      }
    }
    const count = (c) => [...groups.values()].filter((g) => g.cat === c).length;
    lines.push(
      `| ${theme} | ${count("fail")} | ${count("warn")} | ${count("shared-fail")} | ${count("tiny")} | ${count("clipped")} | ${overflow} | ${shrunk} |`
    );
    const order = ["fail", "warn", "shared-fail", "shared-warn", "tiny", "clipped"];
    const rows = [...groups.values()]
      .sort((a, b) => order.indexOf(a.cat) - order.indexOf(b.cat) || a.r.p50 - b.r.p50)
      .map((g) => {
        const r = g.r;
        const where = g.screens.length > 3 ? `${g.screens.slice(0, 3).join(", ")} +${g.screens.length - 3}` : g.screens.join(", ");
        if (g.cat === "tiny") return `- tiny ${r.fontSize.toFixed(1)}px "${r.text}" \`${r.path}\` (${where})`;
        if (g.cat === "clipped") return `- clipped ${r.clippedPx}px "${r.text}" \`${r.path}\` (${where})`;
        return `- ${g.cat} **${r.p50}:1** (p10 ${r.p10}, need ${r.need}) "${r.text}" \`${r.path}\` ${r.fontSize.toFixed(1)}px ${r.family} ${r.color} on ${r.bg}${r.kind !== "text" ? ` [${r.kind}]` : ""} (${where})`;
      });
    if (rows.length || misc.length) detail.push(`\n## ${theme}\n`, ...rows, ...misc);
  }
  return [...lines, ...detail].join("\n") + "\n";
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (args["summarize-only"]) {
    const report = JSON.parse(fs.readFileSync(path.join(OUT, "report.json"), "utf8"));
    fs.writeFileSync(path.join(OUT, "summary.md"), summarize(report));
    console.log(`wrote ${path.join(OUT, "summary.md")}`);
    return;
  }
  const { base, shutdown, setupCodePath, dataDir } = startServer({ port: PORT });
  process.on("exit", shutdown);
  process.on("SIGINT", () => {
    shutdown();
    process.exit(130);
  });
  let browser;
  try {
    const setupCode = await waitForFile(setupCodePath, 40000);
    const fam = await seedDemoFamily(base, setupCode, dataDir);
    // Two people without photos, so initials avatars are audited too.
    for (const [name, mode] of [
      ["Sam", "child"],
      ["Jordan", "parent"],
    ]) {
      const body = { name, type: "softphone", mode };
      if (mode === "child") body.child_label = name;
      await api(base, fam.session, "POST", `/api/households/${fam.householdId}/lines`, body);
    }
    const gpSession = await loginSession(base, "demo_grandma", "GrandDemo9a!");
    browser =
      ENGINE === "chromium"
        ? await pw.chromium.launch({ channel: process.env.PW_CHANNEL || "chrome" })
        : await pw.webkit.launch();
    const report = { engine: ENGINE, viewport: `${VW}x${VH}`, at: new Date().toISOString(), themes: {} };
    // Modern first: it is the baseline for the tap-target comparison.
    const order = ["modern", ...THEMES.filter((t) => t !== "modern")].filter(
      (t) => THEMES.includes(t) || t === "modern"
    );
    for (const theme of order) {
      const t0 = Date.now();
      const res = {};
      Object.assign(res, await runGroup(browser, base, { theme, session: fam.session, screens: PARENT_SCREENS, label: "parent" }));
      Object.assign(res, await runGroup(browser, base, { theme, session: fam.kidSession, screens: KID_SCREENS, label: "kid" }));
      Object.assign(res, await runGroup(browser, base, { theme, session: gpSession, screens: GP_SCREENS, label: "grandparent" }));
      Object.assign(res, await runGroup(browser, base, { theme, session: "", screens: LOGGED_OUT_SCREENS, label: "signed out" }));
      report.themes[theme] = res;
      const fails = Object.values(res).flatMap((s) => s.results || []).filter((r) => r.status === "fail").length;
      console.log(`${theme}: ${Object.keys(res).length} screens, ${fails} failing text runs (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
      fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 1));
    }
    fs.writeFileSync(path.join(OUT, "summary.md"), summarize(report));
    console.log(`wrote ${path.relative(ROOT, path.join(OUT, "summary.md"))}`);
  } finally {
    await browser?.close();
    shutdown();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
