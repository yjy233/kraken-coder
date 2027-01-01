import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode, ReactPortal } from 'react';
import { Check, CircleAlert, Copy, FileCode2, Maximize2, PanelsTopLeft, X } from 'lucide-react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { canvasFence, canvasImage, canvasLinks, canvasUrl, mountCanvas, type CanvasSpec } from '../../src/client/canvas.js';
import { renderWidget } from '../../src/client/canvas-widgets.js';
import { canvasPicker } from '../../src/client/canvas-viewer.js';
import { ChatImage, ImageTarget, MarkdownImage, markdownUrl } from './ChatImage.js';
import type { Workspace } from './useWorkspace.js';
import '../../web/canvas.css';
import { safeMarkdown } from './SafeMarkdown.js';
import './canvas.css';

export const CanvasNavigation = createContext<(url: string) => void>(() => {});

function LinkedPreview({ title, tree, open, fallback }: {
  title: string; tree: DocumentFragment; open(url: string): void; fallback(): void;
}) {
  const [hint, setHint] = useState('');
  return <div className="canvas-linked">
    <iframe title={title} className="canvas-html" sandbox="allow-same-origin" src="./canvas-frame.html"
      onLoad={event => { if (!mountCanvas(event.currentTarget, tree, open, setHint)) fallback(); }} />
    {hint && <span className="canvas-destination ellipsis" dir="ltr">{hint}</span>}
  </div>;
}

/** Only upgrade completed, explicitly labelled code blocks in assistant messages. */
export const CanvasFence: Components['pre'] = ({ node, children }) => {
  const code = node?.children[0];
  if (code?.type === 'element' && code.tagName === 'code' && code.children[0]?.type === 'text') {
    const format = String(code.properties.className).match(/^language-(.+)$/i)?.[1];
    const content = code.children[0].value.replace(/\n$/, '');
    const card = format && canvasFence(format, content);
    if (card) return <CanvasCard {...card} />;
  }
  return <pre>{children}</pre>;
};

function DocumentPreview({ content, open }: { content: string; open(url: string): void }) {
  return <Markdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={markdownUrl}
    components={{ ...safeMarkdown, img: MarkdownImage, a: ({ href, children }) => {
      const url = canvasUrl(href);
      return url ? <button type="button" className="canvas-link" title={url}
        onClick={e => { if (e.isTrusted) open(url); }}>{children}</button> : <span>{children}</span>;
    } }}>{content}</Markdown>;
}

// Keep React context for protected project images and Markdown inside the shared DOM widgets.
function WidgetPreview({ card, open }: { card: CanvasSpec; open(url: string): void }) {
  const root = useRef<HTMLDivElement>(null);
  const navigate = useRef(open);
  navigate.current = open;
  const [portals, setPortals] = useState<ReactPortal[]>([]);
  useLayoutEffect(() => {
    const host = root.current!;
    let live = true, scheduled = false, id = 0;
    const slots = new Map<HTMLElement, ReactPortal>();
    function slot(content: ReactNode, media = false) {
      const el = document.createElement(media ? 'span' : 'div');
      el.className = media ? 'kc-media' : 'kc-document';
      slots.set(el, createPortal(content, el, String(id++)));
      // A map selection can also mount a photo after the initial render.
      if (!scheduled) {
        scheduled = true;
        queueMicrotask(() => {
          if (!live) return;
          scheduled = false;
          for (const key of slots.keys()) if (!host.contains(key)) slots.delete(key);
          setPortals([...slots.values()]);
        });
      }
      return el;
    }
    const openUrl = (url: string) => navigate.current(url);
    host.replaceChildren(renderWidget(card, {
      openUrl, image: (src, alt) => slot(<ChatImage path={src} label={alt} />, true),
      markdown: text => slot(<DocumentPreview content={text} open={openUrl} />),
      embed: child => slot(<CanvasCard {...child} />),
    }));
    if (!slots.size) setPortals([]);
    return () => { live = false; host.replaceChildren(); };
  }, [card.content, card.format]);
  return <div ref={root}>{portals}</div>;
}

export function CanvasViewer({ workspace: w, close }: { workspace: Workspace; close(): void }) {
  const picker = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [card, setCard] = useState<CanvasSpec>();
  useLayoutEffect(() => {
    picker.current!.replaceChildren(canvasPicker(setCard));
    dialog.current!.showModal();
  }, []);
  function navigate(url: string) {
    close();
    if (w.target) void window.kraken.browser(w.target, { action: 'open-link', url })
      .catch(error => w.setNotice(String(error)));
  }
  return <dialog className="kc-viewer" ref={dialog} onClose={close} aria-label="打开画布">
    <header><strong>打开画布</strong><button className="icon" aria-label="关闭预览" onClick={close}><X /></button></header>
    <div className="kc-viewer-body">
      <div className="kc-editor" ref={picker} />
      <div className="kc-result"><ImageTarget.Provider value={w.target}><CanvasNavigation.Provider value={navigate}>
        {card ? <CanvasCard key={card.content} {...card} /> : <div className="kc-empty">选择示例、打开文件或粘贴 JSON 预览画布</div>}
      </CanvasNavigation.Provider></ImageTarget.Provider></div>
    </div>
  </dialog>;
}

export const CanvasCard = memo(function CanvasCard(card: CanvasSpec) {
  const { title, format, content, language } = card;
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  useLayoutEffect(() => { if (expanded) dialog.current?.showModal(); }, [expanded]);
  const [source, setSource] = useState(false);
  const [broken, setBroken] = useState(false);
  const [staticOnly, setStaticOnly] = useState(false);
  const navigate = useContext(CanvasNavigation);
  function open(url: string) {
    if (dialog.current?.open) dialog.current.close();
    navigate(url);
  }
  const [copy, setCopy] = useState<'ready' | 'done' | 'failed'>('ready');
  const visual = format === 'html' || format === 'svg';
  const links = useMemo(() => !staticOnly && canvasLinks(card), [format, content, staticOnly]);
  const data = useMemo(() => links ? undefined : canvasImage(card), [format, content, links]);
  const invalid = visual && !links && (!data || broken);
  async function copySource() {
    try { await navigator.clipboard.writeText(content); setCopy('done'); }
    catch { setCopy('failed'); }
    setTimeout(() => setCopy('ready'), 2000);
  }
  const copyLabel = copy === 'done' ? '已复制' : copy === 'failed' ? '复制失败' : '复制源码';
  function panel(large: boolean) {
    return <>
      <div className="canvas-bar">
        <span className="canvas-mark">{format === 'code' ? <FileCode2 /> : <PanelsTopLeft />}</span>
        <strong className="ellipsis" title={title}>{title}</strong>
        <span className="canvas-format ellipsis">{format === 'code' && language ? language : format.toUpperCase()}</span>
        <span className="spacer" />
        {!invalid && format !== 'code' && <div className="canvas-mode">
          <button aria-pressed={!source} onClick={() => setSource(false)}>预览</button>
          <button aria-pressed={source} onClick={() => setSource(true)}>源码</button>
        </div>}
        <button className="icon" aria-label={copyLabel} title={copyLabel} onClick={() => void copySource()}>
          {copy === 'done' ? <Check className="canvas-ok" /> : copy === 'failed' ? <CircleAlert /> : <Copy />}
        </button>
        {large ? <button className="icon" aria-label="关闭画布" title="关闭画布" onClick={() => dialog.current?.close()}><X /></button> :
          <button className="icon" aria-label="放大画布" title="放大画布" onClick={() => setExpanded(true)}><Maximize2 /></button>}
      </div>
      {invalid && <p className="canvas-error">无法生成静态预览，已显示源码。</p>}
      <div className="canvas-content">
        {invalid || source || format === 'code' ? <pre className="canvas-source">{content}</pre> :
          card.widget ? <WidgetPreview card={card} open={open} /> :
          links ? <LinkedPreview title={title} tree={links} open={open} fallback={() => setStaticOnly(true)} /> :
          visual ? <img src={data} alt={title} draggable={false} onError={() => setBroken(true)} /> :
            <article className="answer canvas-document">
              <DocumentPreview content={content} open={open} />
            </article>}
      </div>
    </>;
  }
  return <section className="canvas-card" aria-label={'画布 · ' + title}>
    {panel(false)}
    {expanded && <dialog ref={dialog} className="canvas-dialog" aria-label={title} onClose={() => setExpanded(false)}
      onKeyDown={event => event.stopPropagation()}>
      {panel(true)}
    </dialog>}
  </section>;
});
