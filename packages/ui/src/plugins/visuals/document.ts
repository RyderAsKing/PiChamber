/**
 * Builds the `srcdoc` for a Visuals page.
 *
 * The page runs in a frame sandboxed with `allow-scripts` only: an opaque
 * origin with no access to PiChamber, its storage, or its cookies. On top of
 * that the document starts with a Content-Security-Policy that blocks every
 * network request unless the user allowed network in the plugin's settings.
 * A later CSP in the page can only add restrictions, never lift these.
 *
 * A page's own CSP cannot stop it navigating its frame away (`location`,
 * `<meta http-equiv="refresh">`), which would load a remote page and carry
 * data out in the URL. So the page sits in an inner frame, inside an outer
 * sandboxed document whose `frame-src 'none'` blocks that navigation while
 * network is off. The outer document only lays out the inner frame and
 * relays its messages to the app.
 */

import { PAGE_PARTS_STYLE, STANDARD_THEME_ALIASES, pagePartsScript } from './pageParts';

export const VISUAL_MESSAGE_KEY = '__pichamberVisual';

/**
 * Set by the outer document on every message it forwards: whether the user
 * acted in the page just now (`navigator.userActivation.isActive` in that
 * document). A click or key press anywhere else in PiChamber activates the
 * app's own document, never the page's frames, so the app's own activation
 * cannot stand in for this: a page can take focus without a click. The page
 * cannot write the field, since the outer document sets or removes it.
 */
const VISUAL_ACTIVE_KEY = '__pichamberActive';

/** Theme values handed to the page as CSS variables. */
export interface VisualTheme {
  colorScheme: 'light' | 'dark';
  bg: string;
  surface: string;
  fg: string;
  muted: string;
  border: string;
  accent: string;
  font: string;
  mono: string;
  /** Data series colours, from the theme's chart palette. */
  series: [string, string, string, string, string];
  good: string;
  warn: string;
  bad: string;
}

interface VisualDocumentOptions {
  html: string;
  theme: VisualTheme;
  allowNetwork: boolean;
  /**
   * An extension's page: adds `window.pichamber` (its data, the open item,
   * `run` and `open`), seeded with the state at build time; later changes
   * arrive as messages, so they never reload the page.
   */
  extension?: { data: unknown; item: string | null };
}

const OFFLINE_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'unsafe-inline' data:",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src blob:",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const ONLINE_POLICY = [
  "default-src * data: blob: 'unsafe-inline' 'unsafe-eval'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

export const visualContentSecurityPolicy = (allowNetwork: boolean): string => (
  allowNetwork ? ONLINE_POLICY : OFFLINE_POLICY
);

/** Strips characters that could end a CSS declaration from a theme value. */
const cssValue = (value: string): string => value.replace(/[;{}<>]/g, '').trim();

/** Shades of the first series colour for ordered values, strongest first, mixed toward the background. */
const SERIES_SHADES = [100, 72, 48, 28];

const themeVariables = (theme: VisualTheme): string => {
  const values: Record<string, string> = {
    bg: theme.bg, surface: theme.surface, fg: theme.fg, muted: theme.muted, border: theme.border,
    accent: theme.accent, font: theme.font, mono: theme.mono,
    good: theme.good, warn: theme.warn, bad: theme.bad, radius: '10px',
  };
  theme.series.forEach((color, index) => { values[`c${index + 1}`] = color; });
  SERIES_SHADES.forEach((share, index) => {
    values[`shade-${index + 1}`] = share === 100
      ? 'var(--pc-c1)'
      : `color-mix(in oklab, var(--pc-c1) ${share}%, var(--pc-bg))`;
  });
  return Object.entries(values).map(([name, value]) => `--pc-${name}:${cssValue(value)}`).join(';');
};

/**
 * Zero-specificity defaults (`:where`), so any rule in the page wins. They
 * make plain markup look at home in the chat: the page has no background of
 * its own, so it sits right on the chat (and any wallpaper behind it), with an 8px gutter (room for focus rings and shadows), text
 * stays at the chat's sizes, and SVG labels come out small and muted unless
 * the page colours them. The agent adds only layout.
 */
const BASE_STYLE = [
  ':where(html){background:transparent;padding:8px;scrollbar-width:none}',
  'html::-webkit-scrollbar{display:none}',
  ':where(body){margin:0;font-family:var(--pc-font);color:var(--pc-fg);font-size:14px;line-height:1.55;'
    + '-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}',
  ':where(*,*::before,*::after){box-sizing:border-box}',
  ':where(h1,h2,h3,h4){margin:0 0 .5em;line-height:1.3;font-weight:600;text-wrap:balance}',
  ':where(h1){font-size:16px}:where(h2){font-size:15px}:where(h3){font-size:14px}:where(h4){font-size:13px;color:var(--pc-muted)}',
  ':where(p){margin:0 0 .75em;text-wrap:pretty}:where(small,figcaption,caption,legend){color:var(--pc-muted);font-size:12px}',
  ':where(a){color:var(--pc-accent);text-underline-offset:2px}',
  ':where(hr){border:0;border-top:1px solid var(--pc-border);margin:16px 0}',
  ':where(code,pre,kbd,samp){font-family:var(--pc-mono);font-size:12.5px}',
  ':where(pre){background:var(--pc-surface);border:1px solid var(--pc-border);border-radius:8px;padding:12px;overflow:auto}',
  ':where(:not(pre)>code){background:var(--pc-surface);border-radius:4px;padding:1px 4px}',
  ':where(table){border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}',
  ':where(th){text-align:left;font-weight:500;color:var(--pc-muted);font-size:12px}',
  ':where(th,td){padding:8px 10px;border-bottom:1px solid var(--pc-border);vertical-align:top}',
  ':where(button,input,select,textarea){font:inherit;color:inherit}',
  ':where(button){background:var(--pc-surface);border:1px solid var(--pc-border);border-radius:8px;padding:6px 12px;cursor:pointer}',
  ':where(button:hover){border-color:var(--pc-muted)}',
  ':where(input,select,textarea){background:var(--pc-bg);border:1px solid var(--pc-border);border-radius:8px;padding:6px 10px}',
  ':where(input[type=range],input[type=checkbox],input[type=radio]){accent-color:var(--pc-accent)}',
  // Inherited, so a font-size or fill set on the text, its group, or by a
  // page rule still wins. Shapes with no fill of their own get the muted
  // colour instead of black. Skipped where the svg sets its own (an icon's
  // fill="none"): a page rule would beat the attribute.
  ':where(svg){overflow:visible;font-family:var(--pc-font);font-variant-numeric:tabular-nums}',
  ':where(svg:not([fill])){fill:var(--pc-muted)}:where(svg:not([font-size])){font-size:12px}',
].join('');

const themeStyle = (theme: VisualTheme): string => (
  `:root{color-scheme:${theme.colorScheme};${themeVariables(theme)};${STANDARD_THEME_ALIASES}}${BASE_STYLE}`
);

/**
 * Reports the content height to the host so the frame fits its page (the
 * root's own box, so a page shorter than the frame can still shrink it), and
 * hands link clicks to the host instead of navigating the frame away.
 */
const hostBridge = `(function(){
var K=${JSON.stringify(VISUAL_MESSAGE_KEY)};var last=-1;
function post(m){m[K]=true;try{parent.postMessage(m,'*')}catch(e){}}
function report(){var d=document.documentElement;if(!d)return;
var h=d.getBoundingClientRect().height;
if(d.scrollHeight>innerHeight)h=Math.max(h,d.scrollHeight);
h=Math.ceil(h);if(h!==last){last=h;post({type:'height',height:h})}}
addEventListener('load',report);
if(typeof ResizeObserver==='function'){var ro=new ResizeObserver(report);
document.addEventListener('DOMContentLoaded',function(){ro.observe(document.documentElement);if(document.body)ro.observe(document.body);report()})}
else{setInterval(report,500)}
document.addEventListener('click',function(e){var t=e.target;
while(t&&t.nodeType===1&&t.tagName!=='A')t=t.parentNode;
if(!t||t.nodeType!==1)return;var href=t.getAttribute('href')||'';
if(!href||href.charAt(0)==='#')return;e.preventDefault();
var url;try{url=new URL(href,'https://invalid.local/').href}catch(x){return}
if(/^https?:/i.test(url)&&url.indexOf('https://invalid.local/')!==0)post({type:'open',url:url})},true);
})();`;

/** JSON for an inline script: `<` escaped so the data cannot end the script. */
const scriptJson = (value: unknown): string => {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  return (json ?? 'undefined').replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
};

/**
 * `<pc-working>` for an extension's page: the app's working mark (the
 * agent's pixel grid), with its `label` attribute shimmering beside it the
 * way the agent's working line does. Opacity and transform only, so a page
 * that keeps a few running costs no repaints; reduced motion stills both.
 * Same timings as `WorkingMark` and the `oc-shimmer-*` rules in index.css.
 */
const WORKING_STYLE = [
  ':where(pc-working){display:inline-flex;align-items:center;gap:6px;color:var(--pc-muted);vertical-align:middle;min-width:0;flex:none}',
  'pc-working>.pcw-grid{display:grid;grid-template-columns:repeat(3,3px);gap:1px;flex:none}',
  'pc-working>.pcw-grid>i{width:3px;height:3px;border-radius:50%;background:currentColor;opacity:.15;animation:pcw-on 650ms ease-in-out infinite}',
  '@keyframes pcw-on{0%,100%{opacity:.15}50%{opacity:1}}',
  'pc-working>.pcw-label{position:relative;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  'pc-working .pcw-clip{position:absolute;inset:0;overflow:hidden;pointer-events:none;user-select:none}',
  'pc-working .pcw-band{position:absolute;top:0;bottom:0;left:0;width:600%;display:flex;align-items:center;'
    + '-webkit-mask-image:linear-gradient(90deg,transparent 35%,#000 50%,transparent 65%);mask-image:linear-gradient(90deg,transparent 35%,#000 50%,transparent 65%);'
    + '-webkit-mask-size:33.3333% 100%;mask-size:33.3333% 100%;animation:pcw-band 1.4s linear infinite}',
  'pc-working .pcw-band::after{content:attr(data-text);display:block;width:calc(100% / 6);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--pc-fg);animation:pcw-glint 1.4s linear infinite}',
  '@keyframes pcw-band{from{transform:translateX(-66.6667%)}to{transform:translateX(0)}}',
  '@keyframes pcw-glint{from{transform:translateX(400%)}to{transform:translateX(0)}}',
  '@media (prefers-reduced-motion:reduce){pc-working>.pcw-grid>i{animation:none}pc-working .pcw-clip{display:none}}',
].join('');

const workingElement = `(function(){
if(typeof customElements==='undefined'||customElements.get('pc-working'))return;
var D=[90,180,270,0,90,180,90,180,270];
customElements.define('pc-working',class extends HTMLElement{
static get observedAttributes(){return['label']}
connectedCallback(){this.draw()}attributeChangedCallback(){if(this.isConnected)this.draw()}
draw(){var grid=document.createElement('span');grid.className='pcw-grid';grid.setAttribute('aria-hidden','true');
D.forEach(function(d){var c=document.createElement('i');c.style.animationDelay=d+'ms';grid.append(c)});
var parts=[grid];var label=this.getAttribute('label');
if(label){var l=document.createElement('span');l.className='pcw-label';l.textContent=label;
var clip=document.createElement('span');clip.className='pcw-clip';clip.setAttribute('aria-hidden','true');
var band=document.createElement('span');band.className='pcw-band';band.setAttribute('data-text',label);clip.append(band);l.append(clip);parts.push(l);
this.removeAttribute('role');this.removeAttribute('aria-label')}
else{this.setAttribute('role','img');this.setAttribute('aria-label','Working')}
this.replaceChildren.apply(this,parts)}});
})();`;

/**
 * `window.pichamber` for an extension's page. `data` and `item` are the
 * current values; `onData` and `onItem` call back now (when there is a
 * value) and on every change, and return an unsubscribe. `run(command, args)`
 * asks the app to run one of the session's commands and settles when it
 * answers; `open(panel, item)` asks it to open a panel. The app honours both
 * only right after a click in the page. Messages from anything but the
 * frame's parent are ignored.
 */
const extensionBridge = (state: { data: unknown; item: string | null }): string => `(function(){
var K=${JSON.stringify(VISUAL_MESSAGE_KEY)};var seq=0;var pending={};var dataCbs=[];var itemCbs=[];
function post(m){m[K]=true;try{parent.postMessage(m,'*')}catch(e){}}
function call(cbs,v){cbs.slice().forEach(function(cb){try{cb(v)}catch(x){setTimeout(function(){throw x})}})}
function sub(cbs,cb,has,v){if(typeof cb!=='function')return function(){};cbs.push(cb);if(has)try{cb(v)}catch(x){setTimeout(function(){throw x})}
return function(){var i=cbs.indexOf(cb);if(i>=0)cbs.splice(i,1)}}
var api={data:${scriptJson(state.data)},item:${scriptJson(state.item)},
onData:function(cb){return sub(dataCbs,cb,api.data!==undefined,api.data)},
onItem:function(cb){return sub(itemCbs,cb,true,api.item)},
run:function(command,args){return new Promise(function(resolve,reject){var id=++seq;pending[id]={resolve:resolve,reject:reject};
post({type:'run',id:id,command:String(command),args:args==null?undefined:String(args)})})},
open:function(panel,item){post({type:'open-panel',panel:String(panel),item:item==null?undefined:String(item)})}};
window.pichamber=api;
addEventListener('message',function(e){if(e.source!==parent)return;var d=e.data;if(!d||typeof d!=='object'||d[K]!==true)return;
if(d.type==='data'){api.data=d.data;call(dataCbs,d.data)}
else if(d.type==='item'){api.item=typeof d.item==='string'?d.item:null;call(itemCbs,api.item)}
else if(d.type==='result'){var p=pending[d.id];if(!p)return;delete pending[d.id];
if(d.ok)p.resolve();else p.reject(new Error(typeof d.error==='string'?d.error:'The command did not run'))}});
post({type:'ready'});
})();`;

const DOCTYPE_RE = /^\s*<!doctype[^>]*>/i;

/**
 * The page itself. Our head comes first so its policy applies before any of
 * the page's own markup; the page's doctype is dropped and replaced with
 * ours so the page still renders in standards mode.
 */
const buildPageDocument = ({ html, theme, allowNetwork, extension }: VisualDocumentOptions): string => {
  const body = html.replace(DOCTYPE_RE, '');
  return '<!doctype html>'
    + `<meta http-equiv="Content-Security-Policy" content="${visualContentSecurityPolicy(allowNetwork)}">`
    + '<meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + `<style>${themeStyle(theme)}</style>`
    + `<script>${hostBridge}</script>`
    + (extension
      ? `<style>${WORKING_STYLE}${PAGE_PARTS_STYLE}</style><script>${extensionBridge(extension)}${workingElement}${pagePartsScript}</script>`
      : '')
    + body;
};

/**
 * The outer document's policy. Its `frame-src 'none'` blocks the inner
 * frame's navigation while network is off. A srcdoc frame inherits this
 * policy on top of its own, so it is the page's own policy: anything
 * narrower here would block the page's data: images, fonts and media.
 */
export const visualOuterPolicy = (allowNetwork: boolean): string => visualContentSecurityPolicy(allowNetwork);

/**
 * Forwards the inner page's own messages, and nothing else, to the app, each
 * marked with whether the user acted in the page just now
 * (`VISUAL_ACTIVE_KEY`). For an extension's page it also forwards the app's
 * messages to the page.
 */
const outerRelay = (twoWay: boolean): string => `(function(){
var K=${JSON.stringify(VISUAL_MESSAGE_KEY)};var A=${JSON.stringify(VISUAL_ACTIVE_KEY)};var f=document.getElementById('p');
addEventListener('message',function(e){if(!f)return;var d=e.data;if(!d||typeof d!=='object'||d[K]!==true)return;
if(e.source===f.contentWindow){var u=navigator.userActivation;if(u)d[A]=u.isActive===true;else delete d[A];
try{parent.postMessage(d,'*')}catch(x){}return}
${twoWay ? "if(e.source===parent&&f.contentWindow){try{f.contentWindow.postMessage(d,'*')}catch(x){}}" : ''}});
})();`;

const escapeAttribute = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** The `srcdoc` for the app's frame: the outer document holding the page. */
export const buildVisualDocument = (options: VisualDocumentOptions): string => (
  '<!doctype html>'
    + `<meta http-equiv="Content-Security-Policy" content="${visualOuterPolicy(options.allowNetwork)}">`
    + '<meta charset="utf-8">'
    + `<style>:root{color-scheme:${options.theme.colorScheme}}html,body{margin:0;height:100%;overflow:hidden;background:transparent}`
    + 'iframe{display:block;border:0;width:100%;height:100%}</style>'
    + `<iframe id="p" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapeAttribute(buildPageDocument(options))}"></iframe>`
    + `<script>${outerRelay(Boolean(options.extension))}</script>`
);

/** Reads the app's current theme from its CSS variables. */
export const readVisualTheme = (root: HTMLElement, colorScheme: 'light' | 'dark'): VisualTheme => {
  const style = getComputedStyle(root);
  const read = (name: string, fallback: string): string => style.getPropertyValue(name).trim() || fallback;
  return {
    colorScheme,
    bg: read('--background', colorScheme === 'dark' ? '#111' : '#fff'),
    surface: read('--surface-elevated', colorScheme === 'dark' ? '#1a1a1a' : '#f6f6f6'),
    fg: read('--foreground', colorScheme === 'dark' ? '#eee' : '#111'),
    muted: read('--muted-foreground', '#888'),
    border: read('--interactive-border', colorScheme === 'dark' ? '#333' : '#ddd'),
    accent: read('--primary-base', '#3b82f6'),
    font: read('--font-sans', 'system-ui, sans-serif'),
    mono: read('--font-mono', 'ui-monospace, monospace'),
    series: [
      read('--chart-1', '#3b82f6'),
      read('--chart-2', '#10b981'),
      read('--chart-3', '#f59e0b'),
      read('--chart-4', '#8b5cf6'),
      read('--chart-5', '#ef4444'),
    ],
    good: read('--status-success', '#16a34a'),
    warn: read('--status-warning', '#d97706'),
    bad: read('--status-error', '#dc2626'),
  };
};

export interface VisualDetails {
  title: string;
  html: string;
  height?: number;
}

/** The `render_html` result details, or `null` when the shape is not ours. */
export const parseVisualDetails = (metadata: unknown): VisualDetails | null => {
  if (!metadata || typeof metadata !== 'object') return null;
  const record = metadata as Record<string, unknown>;
  if (typeof record.html !== 'string' || record.html.length === 0) return null;
  const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : 'Untitled page';
  const height = typeof record.height === 'number' && Number.isFinite(record.height) ? record.height : undefined;
  return { title, html: record.html, ...(height !== undefined ? { height } : {}) };
};

/** A file name for Download, from the page title. */
export const visualFileName = (title: string): string => {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${slug || 'page'}.html`;
};

const OPEN_INTERVAL_MS = 1_000;

/**
 * Whether the user acted in the page just now, as its outer document marked
 * the message (`VISUAL_ACTIVE_KEY`); undefined where the browser cannot tell.
 */
export const pageUserActive = (message: Record<string, unknown>): boolean | undefined => {
  const active = message[VISUAL_ACTIVE_KEY];
  return typeof active === 'boolean' ? active : undefined;
};

/**
 * Whether a page's link message may open a window: the click that sent it
 * focused the page's frame and still counts as a user action (when the
 * browser can tell), and the last open was at least a second ago (or
 * `intervalMs`: an extension's run and open requests use a shorter one).
 */
export const canOpenLink = ({ frameFocused, userActive, now, lastOpenAt, intervalMs = OPEN_INTERVAL_MS }: {
  frameFocused: boolean;
  /** `pageUserActive` of the message; undefined where the browser cannot tell. */
  userActive: boolean | undefined;
  now: number;
  lastOpenAt: number;
  intervalMs?: number;
}): boolean => frameFocused && userActive !== false && now - lastOpenAt >= intervalMs;
