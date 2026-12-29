import { useEffect, useId, useRef, useState } from 'react';
import { Archive, ArchiveRestore, Ellipsis, LoaderCircle, MessageCircle, Trash2 } from 'lucide-react';
import type { SessionSummary } from '../shared.js';
import { Dialog } from './Settings.js';
import { errorText, type Workspace } from './useWorkspace.js';

export function SessionMenu({ session, workspace: w, remove }: {
  session: SessionSummary; workspace: Workspace; remove: (session: SessionSummary) => void;
}) {
  const id = useId();
  const popover = useRef<HTMLDivElement>(null);
  return <>
    <button className="icon session-more" popoverTarget={id} title="会话操作" aria-label={'会话操作 · ' + session.title}
      disabled={w.opening || w.offline || w.busy.includes('manage')}><Ellipsis /></button>
    <div className="session-menu" popover="auto" ref={popover} id={id}>
      <button onClick={() => { popover.current?.hidePopover(); void w.manageSession('archiveSession', session); }}>
        <Archive />归档会话
      </button>
      <button className="danger" onClick={() => { popover.current?.hidePopover(); remove(session); }}>
        <Trash2 />删除会话…
      </button>
    </div>
  </>;
}

export function DeleteDialog({ session, workspace: w, close }: {
  session: SessionSummary; workspace: Workspace; close: () => void;
}) {
  return <Dialog title="永久删除会话？" close={close}>
    <p>将永久删除「{session.title}」的会话记录和子任务历史，无法恢复。项目文件会保留。</p>
    <div className="dialog-actions">
      <button className="secondary" onClick={close}>取消</button>
      <button className="primary danger" onClick={() => { close(); void w.manageSession('deleteSession', session); }}>永久删除</button>
    </div>
  </Dialog>;
}

export function ArchivesDialog({ workspace: w, close, remove }: {
  workspace: Workspace; close: () => void; remove: (session: SessionSummary) => void;
}) {
  const [items, setItems] = useState<SessionSummary[]>();
  const [error, setError] = useState('');
  const id = w.view!.project.workspaceId;
  useEffect(() => {
    let current = true;
    void window.kraken.archives(id).then(value => { if (current) setItems(value); })
      .catch(reason => { if (current) setError(errorText(reason)); });
    return () => { current = false; };
  }, [id]);
  return <Dialog title="已归档会话" close={close}>
    {error ? <p className="warning">{error}</p> : !items ? <LoaderCircle className="spin" /> : !items.length ?
      <p>当前项目还没有已归档会话。</p> : <div className="archive-list">
        {items.map(session => <div className="row" key={session.id}>
          <MessageCircle />
          <span className="ellipsis" title={session.title}>{session.title}</span>
          <button className="small" onClick={() => { close(); void w.manageSession('restoreSession', session); }}><ArchiveRestore />恢复</button>
          <button className="icon danger" title="删除会话" aria-label={'删除会话 · ' + session.title} onClick={() => remove(session)}><Trash2 /></button>
        </div>)}
      </div>}
  </Dialog>;
}
