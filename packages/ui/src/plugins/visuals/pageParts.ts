import { iconSpriteData } from '@/components/icon/sprite';

/**
 * Parts an extension's page can use so it reads like the app instead of
 * drawing its own: `<pc-status>` (a state's mark and word, like a panel
 * row's status), `<pc-row>` (a panel row: mark, number, title, description,
 * meta) and `<pc-markdown>` (Markdown drawn the way the chat draws it, as far
 * as plain elements go). Built with DOM calls, never `innerHTML` from page
 * data; the only markup inserted is the app's own icon paths.
 */

type Inline =
    | string
    | { t: 'code'; text: string }
    | { t: 'strong' | 'em'; c: Inline[] }
    | { t: 'a'; href: string; c: Inline[] };

export type PageMarkdownBlock =
    | { t: 'h'; level: number; c: Inline[] }
    | { t: 'p'; c: Inline[] }
    | { t: 'ul' | 'ol'; items: Inline[][] }
    | { t: 'pre'; text: string }
    | { t: 'quote'; c: Inline[] }
    | { t: 'hr' };

/**
 * The Markdown a page can show: headings, paragraphs, lists, quotes, rules,
 * fenced code, and inline code, bold, italic and links. Anything else stays
 * text. Self-contained (no outside names), because the page gets its source.
 */
export function parsePageMarkdown(text: string): PageMarkdownBlock[] {
    function inline(source: string): Inline[] {
        const out: Inline[] = [];
        const pattern = /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|(?<!\w)__([\s\S]+?)__(?!\w)|\*([^*\s][^*]*?)\*|(?<!\w)_([^_\s][^_]*?)_(?!\w)|\[([^\]]+)\]\(([^)\s]+)\)/g;
        let last = 0;
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(source))) {
            if (match.index > last) out.push(source.slice(last, match.index));
            if (match[1]) out.push({ t: 'code', text: match[2] });
            else if (match[3] !== undefined || match[4] !== undefined) out.push({ t: 'strong', c: inline(match[3] ?? match[4]) });
            else if (match[5] !== undefined || match[6] !== undefined) out.push({ t: 'em', c: inline(match[5] ?? match[6]) });
            else out.push({ t: 'a', href: match[8], c: inline(match[7]) });
            last = pattern.lastIndex;
        }
        if (last < source.length) out.push(source.slice(last));
        return out;
    }
    const FENCE = /^\s*(`{3,}|~{3,})/;
    const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
    const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
    const BULLET = /^\s{0,3}[-*+]\s+(.*)$/;
    const NUMBER = /^\s{0,3}\d{1,9}[.)]\s+(.*)$/;
    const QUOTE = /^\s{0,3}>\s?(.*)$/;
    const startsBlock = (line: string) => FENCE.test(line) || HEADING.test(line) || RULE.test(line)
        || BULLET.test(line) || NUMBER.test(line) || QUOTE.test(line);
    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    const blocks: PageMarkdownBlock[] = [];
    let index = 0;
    while (index < lines.length) {
        const line = lines[index];
        if (!line.trim()) {
            index += 1;
            continue;
        }
        const fence = FENCE.exec(line);
        if (fence) {
            const body: string[] = [];
            index += 1;
            while (index < lines.length && !lines[index].trim().startsWith(fence[1])) {
                body.push(lines[index]);
                index += 1;
            }
            index += 1;
            blocks.push({ t: 'pre', text: body.join('\n') });
            continue;
        }
        const heading = HEADING.exec(line);
        if (heading) {
            blocks.push({ t: 'h', level: heading[1].length, c: inline(heading[2]) });
            index += 1;
            continue;
        }
        if (RULE.test(line)) {
            blocks.push({ t: 'hr' });
            index += 1;
            continue;
        }
        const listPattern = BULLET.test(line) ? BULLET : NUMBER.test(line) ? NUMBER : null;
        if (listPattern) {
            const items: string[] = [];
            while (index < lines.length && lines[index].trim()) {
                const item = listPattern.exec(lines[index]);
                if (item) items.push(item[1]);
                else if (startsBlock(lines[index]) || items.length === 0) break;
                else items[items.length - 1] += ` ${lines[index].trim()}`;
                index += 1;
            }
            blocks.push({ t: listPattern === BULLET ? 'ul' : 'ol', items: items.map(inline) });
            continue;
        }
        if (QUOTE.test(line)) {
            const quoted: string[] = [];
            let quote: RegExpExecArray | null;
            while (index < lines.length && (quote = QUOTE.exec(lines[index]))) {
                quoted.push(quote[1]);
                index += 1;
            }
            blocks.push({ t: 'quote', c: inline(quoted.join(' ')) });
            continue;
        }
        const paragraph: string[] = [];
        while (index < lines.length && lines[index].trim() && (paragraph.length === 0 || !startsBlock(lines[index]))) {
            paragraph.push(lines[index].trim());
            index += 1;
        }
        blocks.push({ t: 'p', c: inline(paragraph.join(' ')) });
    }
    return blocks;
}

const STATUS_ICONS: Record<string, string> = {
    done: iconSpriteData.check,
    failed: iconSpriteData['close-circle'],
    waiting: iconSpriteData.time,
    stopped: iconSpriteData.forbid,
};

/** Zero-specificity, like the page's other defaults, so a page's own rule wins. */
export const PAGE_PARTS_STYLE = [
    ':where(pc-status){display:inline-flex;align-items:center;gap:6px;min-width:0;font-size:12px;font-weight:500;vertical-align:middle}',
    'pc-status>svg{width:14px;height:14px;flex:none}',
    'pc-status>.pcs-dot{width:6px;height:6px;border-radius:50%;background:currentColor;flex:none}',
    ':where(.pcs-success){color:var(--pc-good)}:where(.pcs-error){color:var(--pc-bad)}:where(.pcs-warning){color:var(--pc-warn)}',
    ':where(.pcs-info){color:var(--pc-accent)}:where(.pcs-neutral,.pcs-working){color:var(--pc-muted)}',
    ':where(pc-row){display:flex;align-items:center;gap:8px;min-width:0;padding:6px 8px;border-radius:6px;font-size:13px}',
    ':where(pc-row[interactive]){cursor:pointer}:where(pc-row[interactive]:hover){background:var(--pc-surface)}',
    ':where(pc-row[interactive]:focus-visible){outline:2px solid var(--pc-accent);outline-offset:-2px}',
    'pc-row>.pcr-title{flex:none;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;color:var(--pc-fg)}',
    'pc-row>.pcr-title>.pcr-n{margin-right:6px;font-weight:400;font-variant-numeric:tabular-nums;color:var(--pc-muted)}',
    'pc-row>.pcr-desc{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--pc-muted)}',
    'pc-row>.pcr-desc.pcr-step{font-family:var(--pc-mono);font-size:12px}',
    'pc-row>.pcr-meta{flex:none;font-size:12px;font-variant-numeric:tabular-nums;color:var(--pc-muted)}',
    ':where(pc-markdown){display:block;overflow-wrap:anywhere}',
    ':where(pc-markdown) :where(ul,ol){margin:0 0 .75em;padding-left:1.4em}:where(pc-markdown) :where(li){margin:.2em 0}',
    ':where(pc-markdown) :where(blockquote){margin:0 0 .75em;padding-left:12px;border-left:2px solid var(--pc-border);color:var(--pc-muted)}',
    ':where(pc-markdown) :where(h1,h2,h3,h4,h5,h6){margin:1em 0 .5em}',
    'pc-markdown>:first-child{margin-top:0}pc-markdown>:last-child{margin-bottom:0}',
].join('');

/** The elements, defined once per page. */
export const pagePartsScript = `(function(){
if(typeof customElements==='undefined'||customElements.get('pc-status'))return;
var parse=${parsePageMarkdown.toString()};
var ICONS=${JSON.stringify(STATUS_ICONS).replace(/</g, '\\u003c')};
var WORDS={done:'Done',failed:'Failed',working:'Working',waiting:'Waiting',stopped:'Stopped'};
var TONES={done:'success',failed:'error',working:'info',waiting:'neutral',stopped:'neutral'};
var KNOWN_TONES={success:1,error:1,warning:1,info:1,neutral:1};
function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=text;return n}
function statusOf(node,wordAttr){var state=node.getAttribute('state');if(!WORDS.hasOwnProperty(state))state='';
var tone=node.getAttribute('tone');if(!KNOWN_TONES[tone])tone=TONES[state]||'neutral';
return{state:state,word:node.getAttribute(wordAttr||'label')||WORDS[state]||'',tone:state==='working'?'working':tone}}
var TONE_CLASSES=['pcs-success','pcs-error','pcs-warning','pcs-info','pcs-neutral','pcs-working'];
function mark(status){if(status.state==='working'){var w=document.createElement('pc-working');return w}
if(status.state){var s=el('span');s.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true">'+ICONS[status.state]+'</svg>';return s.firstChild}
var d=el('span','pcs-dot');d.setAttribute('aria-hidden','true');return d}
customElements.define('pc-status',class extends HTMLElement{
static get observedAttributes(){return['state','label','tone','show']}
connectedCallback(){this.draw()}attributeChangedCallback(){if(this.isConnected)this.draw()}
draw(){var st=statusOf(this);var show=this.getAttribute('show')||'both';var cl=this.classList;TONE_CLASSES.forEach(function(c){cl.remove(c)});cl.add('pcs-'+st.tone);var parts=[];
if(st.state==='working'&&show!=='mark'){var w=document.createElement('pc-working');if(st.word)w.setAttribute('label',st.word);parts.push(w)}
else{if(show!=='word')parts.push(mark(st));if(show!=='mark'&&st.word)parts.push(el('span','',st.word))}
if(show==='mark'){this.setAttribute('role','img');this.setAttribute('aria-label',st.word||'Status')}else{this.removeAttribute('role');this.removeAttribute('aria-label')}
this.replaceChildren.apply(this,parts)}});
customElements.define('pc-row',class extends HTMLElement{
static get observedAttributes(){return['heading','number','description','step','meta','state','status','tone','interactive']}
connectedCallback(){if(!this._keys){this._keys=true;var self=this;this.addEventListener('keydown',function(e){
if(self.hasAttribute('interactive')&&(e.key==='Enter'||e.key===' ')){e.preventDefault();self.click()}})}this.draw()}
attributeChangedCallback(){if(this.isConnected)this.draw()}
draw(){var parts=[];var st=statusOf(this,'status');var a=this.getAttribute.bind(this);
function status(show){var m=document.createElement('pc-status');if(a('state'))m.setAttribute('state',a('state'));if(a('status'))m.setAttribute('label',a('status'));if(a('tone'))m.setAttribute('tone',a('tone'));m.setAttribute('show',show);return m}
if(st.state||st.word)parts.push(status('mark'));
var title=el('span','pcr-title');if(a('number')){title.append(el('span','pcr-n',a('number')))}title.append(a('heading')||'');parts.push(title);
var desc=a('description')||a('step')||'';var dn=el('span','pcr-desc'+(a('description')?'':' pcr-step'),desc);parts.push(dn);
if(a('meta'))parts.push(el('span','pcr-meta',a('meta')));
else if(st.word)parts.push(status('word'));
if(this.hasAttribute('interactive')){this.setAttribute('role','button');this.tabIndex=0}else{this.removeAttribute('role');this.removeAttribute('tabindex')}
this.setAttribute('aria-label',(a('heading')||'')+(st.word?': '+st.word:''));
this.replaceChildren.apply(this,parts)}});
function inline(parent,list){list.forEach(function(x){if(typeof x==='string'){parent.append(x);return}
if(x.t==='code'){parent.append(el('code','',x.text));return}
if(x.t==='a'){if(/^(https?:|mailto:)/i.test(x.href)){var a=el('a');a.setAttribute('href',x.href);inline(a,x.c);parent.append(a)}else inline(parent,x.c);return}
var n=el(x.t==='strong'?'strong':'em');inline(n,x.c);parent.append(n)})}
function blocks(root,list){root.replaceChildren();list.forEach(function(b){var n;
if(b.t==='h'){n=el('h'+b.level);inline(n,b.c)}else if(b.t==='p'){n=el('p');inline(n,b.c)}
else if(b.t==='pre'){n=el('pre');n.append(el('code','',b.text))}else if(b.t==='hr'){n=el('hr')}
else if(b.t==='quote'){n=el('blockquote');inline(n,b.c)}
else{n=el(b.t);b.items.forEach(function(item){var li=el('li');inline(li,item);n.append(li)})}
root.append(n)})}
customElements.define('pc-markdown',class extends HTMLElement{
connectedCallback(){if(this._text!==undefined){this.draw();return}
var self=this;function start(){if(self._text===undefined)self._text=self.textContent||'';self.draw()}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',start,{once:true});else start()}
get text(){return this._text||''}set text(v){this._text=v==null?'':String(v);if(this.isConnected)this.draw()}
draw(){blocks(this,parse(this._text||''))}});
})();`;

/**
 * The theme under the variable names MCP Apps hosts use, so a page written
 * for one of those hosts picks up the app's colours too. The same values as
 * the `--pc-*` variables.
 */
export const STANDARD_THEME_ALIASES = [
    '--color-background-primary:var(--pc-bg)',
    '--color-background-secondary:var(--pc-surface)',
    '--color-background-tertiary:var(--pc-surface)',
    '--color-background-inverse:var(--pc-fg)',
    '--color-text-primary:var(--pc-fg)',
    '--color-text-secondary:var(--pc-muted)',
    '--color-text-tertiary:var(--pc-muted)',
    '--color-text-inverse:var(--pc-bg)',
    '--color-text-info:var(--pc-accent)',
    '--color-text-danger:var(--pc-bad)',
    '--color-text-success:var(--pc-good)',
    '--color-text-warning:var(--pc-warn)',
    '--color-border-primary:var(--pc-border)',
    '--color-border-secondary:var(--pc-border)',
    '--color-border-danger:var(--pc-bad)',
    '--color-ring-primary:var(--pc-accent)',
    '--font-sans:var(--pc-font)',
    '--font-mono:var(--pc-mono)',
    '--border-radius-md:var(--pc-radius)',
].join(';');
