import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, CircleAlert, Copy, FileCode2, Maximize2, PanelsTopLeft, X } from 'lucide-react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { canvasImage, canvasLinks, canvasUrl, mountCanvas, parseCanvas, type CanvasSpec } from '../../src/client/canvas.js';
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

export const safeMarkdown: Components = {
  a: ({ children, href }) => <span className="link" title={href}>{children}{href && <span className="link-url"> ({href})</span>}</span>,
  img: ({ alt }) => <span>{alt}</span>,
};

/** Only upgrade completed, explicitly labelled code blocks in assistant messages. */
export const CanvasFence: Components['pre'] = ({ node, children }) => {
  const code = node?.children[0];
  if (code?.type === 'element' && code.tagName === 'code' && code.children[0]?.type === 'text') {
    const format = String(code.properties.className).match(/^language-(canvas|html|svg)$/i)?.[1]?.toLowerCase();
    const content = code.children[0].value.replace(/\n$/, '');
    const card = format === 'canvas' ? parseCanvas(content) : format && content.trimStart().startsWith('<') &&
      parseCanvas({ title: format === 'svg' ? '矢量图' : '网页预览', format, content });
    if (card) return <CanvasCard {...card} />;
  }
  return <pre>{children}</pre>;
};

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
          links ? <LinkedPreview title={title} tree={links} open={open} fallback={() => setStaticOnly(true)} /> :
          visual ? <img src={data} alt={title} draggable={false} onError={() => setBroken(true)} /> :
            <article className="answer canvas-document">
              <Markdown remarkPlugins={[remarkGfm]} skipHtml components={{ ...safeMarkdown, a: ({ href, children }) => {
                const url = canvasUrl(href);
                return url ? <button type="button" className="canvas-link" title={url}
                  onClick={e => { if (e.isTrusted) open(url); }}>{children}</button> : <span>{children}</span>;
              } }}>{content}</Markdown>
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
