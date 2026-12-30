import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { defaultUrlTransform, type Components, type UrlTransform } from 'react-markdown';
import { CircleAlert, Image as ImageIcon, LoaderCircle, Maximize2, Scan, X, ZoomIn } from 'lucide-react';
import type { Target } from '../shared.js';
import { classifyImage } from '../../src/client/images.js';
import './images.css';

export const ImageTarget = createContext<Target | undefined>(undefined);

// Only the custom image component receives unfiltered Markdown sources. It never
// passes the original src to Chromium without classifying it and obtaining consent.
export const markdownUrl: UrlTransform = (value, key, node) =>
  node.tagName === 'img' && key === 'src' ? value : defaultUrlTransform(value);

export const MarkdownImage: Components['img'] = ({ src, alt }) =>
  typeof src === 'string' ? <ChatImage key={src} path={src} label={alt} markdown /> : <span>{alt}</span>;

function Lightbox({ src, title, close }: { src: string; title: string; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [actual, setActual] = useState(false);
  useLayoutEffect(() => { ref.current?.showModal(); }, []);
  return createPortal(<dialog className="image-dialog" ref={ref} aria-label={title} onClose={close}
    onKeyDown={event => event.stopPropagation()} onClick={e => { if (e.target === ref.current) ref.current.close(); }}>
    <div className="image-heading">
      <ImageIcon /><strong className="ellipsis">{title}</strong><span className="spacer" />
      <button className="icon" aria-label={actual ? '适应窗口' : '原始尺寸'} title={actual ? '适应窗口' : '原始尺寸'}
        onClick={() => setActual(!actual)}>{actual ? <Scan /> : <ZoomIn />}</button>
      <button className="icon" aria-label="关闭图片" title="关闭图片" onClick={() => ref.current?.close()}><X /></button>
    </div>
    <div className={'image-zoom' + (actual ? ' actual' : '')}>
      <img crossOrigin="anonymous" referrerPolicy="no-referrer" src={src} alt={title} draggable={false} onClick={() => setActual(!actual)} />
    </div>
  </dialog>, document.body);
}

export const ChatImage = memo(function ChatImage({ path, label, markdown }: { path: string; label?: string; markdown?: boolean }) {
  const target = useContext(ImageTarget);
  const source = useMemo(() => classifyImage(path, markdown), [path, markdown]);
  const [src, setSrc] = useState(source?.kind === 'inline' ? source.url : '');
  const [outside, setOutside] = useState(false);
  const [broken, setBroken] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [size, setSize] = useState('');
  const [attempt, setAttempt] = useState(0);
  const node = useRef<HTMLSpanElement>(null);
  const local = source?.kind === 'local' ? source.path : undefined;
  const remote = source?.kind === 'remote' ? source : undefined;
  const title = label?.trim() || local?.split('/').at(-1) || remote?.host || '图片';
  const location = local || remote?.host;
  async function load(confirm: boolean) {
    if (!local || !target) return;
    setOutside(false); setBroken(false);
    try {
      const result = await window.kraken.localImage(target, local, confirm);
      if (result.outside) setOutside(true);
      else if (result.data) setSrc(result.data);
      else setBroken(true);
    } catch { setBroken(true); }
  }
  // Don't read all the files referenced by a long session when reopening it.
  useEffect(() => {
    if (!local || !node.current || !target) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) { observer.disconnect(); void load(false); }
    }, { rootMargin: '500px' });
    observer.observe(node.current);
    return () => observer.disconnect();
  }, [target, local, attempt]);

  if (!source) return <span className="image-invalid">{title}（不支持的图片来源）</span>;
  const prompt = outside || (remote && !src);
  return <span className="chat-image" ref={node}>
    {broken || prompt ? <span className="image-request">
      {broken ? <CircleAlert /> : <ImageIcon />}
      <span className="image-info">
        <strong>{broken ? '无法显示图片' : outside ? '项目外的图片' : '外部图片'}</strong>
        <span>{location ?? title}</span>
      </span>
      {prompt ? <button className="secondary" onClick={() => outside ? void load(true) : setSrc(remote!.url)}>
        {outside ? '查看图片' : '加载图片'}
      </button> : (local || remote) && <button className="secondary" onClick={() => {
        setBroken(false); setSrc(remote?.url ?? ''); setSize(''); setAttempt(n => n + 1);
      }}>重试</button>}
    </span> : <button className="image-preview" aria-label="放大图片" title={title} disabled={!size} onClick={() => setExpanded(true)}>
      {!size && <span className="image-loading"><LoaderCircle className="spin" />正在加载图片</span>}
      {src && <img crossOrigin="anonymous" referrerPolicy="no-referrer" src={src} alt={title} draggable={false} decoding="async" onError={() => setBroken(true)}
        onLoad={e => setSize(e.currentTarget.naturalWidth + ' × ' + e.currentTarget.naturalHeight)} />}
      {!!size && <span className="image-heading">
        <ImageIcon /><strong className="ellipsis">{title}</strong>
        <span className="spacer" /><small>{size}</small><Maximize2 />
      </span>}
    </button>}
    {expanded && <Lightbox src={src} title={title} close={() => setExpanded(false)} />}
  </span>;
});
