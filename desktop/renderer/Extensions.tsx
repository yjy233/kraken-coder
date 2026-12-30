import { useEffect, useRef, useState } from 'react';
import { ArrowUpLeft, BookOpen, CircleAlert, Folder, LoaderCircle, Plus, Puzzle, RefreshCw, Search, Trash2 } from 'lucide-react';
import type { DesktopExtensions, ExtensionAction, ExtensionSource, Project } from '../shared.js';
import { Dialog, permissions } from './Settings.js';
import { errorText } from './useWorkspace.js';
import './extensions.css';

type Tab = 'skills' | 'plugins' | 'sources';
const tabs = [
  ['skills', '可用技能', BookOpen], ['plugins', '本地插件', Puzzle], ['sources', '技能目录', Folder],
] as const;

function SourceRow({ source, catalog, change, choose }: {
  source: ExtensionSource; catalog: DesktopExtensions;
  change(action: ExtensionAction): void; choose(name: string): void;
}) {
  const [confirm, setConfirm] = useState(false);
  const plugin = source.kind === 'plugin' && source.enabled && !source.error
    ? catalog.plugins.find(p => p.name === source.name) : undefined;
  const skills = plugin ? catalog.skills.filter(skill => skill.plugin === plugin.name) : [];
  const invalid = source.error || (source.kind === 'plugin' && !plugin);
  const toggle = source.enabled ? '停用' : '启用';
  return <section className="extension-source" data-name={source.name}>
    <div className="row">
      {source.kind === 'plugin' ? <Puzzle /> : <Folder />}
      <strong className="ellipsis" title={source.name}>{source.name}</strong>
      {plugin?.version && <small className="ellipsis">{plugin.version}</small>}
      <small className={'source-status' + (source.enabled && !invalid ? ' active' : '')}>
        {!source.enabled ? '已停用' : invalid ? '不可用' : '已启用'}
      </small>
      <button className="small toggle-source" aria-label={toggle + ' ' + source.name}
        onClick={() => { setConfirm(false); change(source.enabled ? 'disable' : 'enable'); }}>{toggle}</button>
      <button className="icon remove-source" title="移除" aria-label={'移除 ' + source.name}
        onClick={() => setConfirm(!confirm)}><Trash2 /></button>
    </div>
    <p className="source-path" title={source.path}>{source.path}</p>
    {source.error && <p className="warning"><CircleAlert />{source.error}</p>}
    {plugin?.description && <p>{plugin.description}</p>}
    {!!plugin?.hookEvents.length && <p><b>Hooks</b> · {plugin.hookEvents.join('、')}</p>}
    {!!plugin?.mcpServers.length && <p><b>MCP</b> · {plugin.mcpServers.join('、')}</p>}
    {!!skills.length && <div className="plugin-skills">{skills.map(skill =>
      <button key={skill.name} data-skill={skill.name} title={skill.description} onClick={() => choose(skill.name)}>
        <code className="ellipsis">${skill.name}</code><ArrowUpLeft />
      </button>)}</div>}
    {confirm && <div className="row remove-confirm">
      <span>从当前项目移除？本地文件会保留。</span>
      <button className="small" onClick={() => setConfirm(false)}>取消</button>
      <button className="small danger confirm-remove" onClick={() => change('remove')}>确认移除</button>
    </div>}
  </section>;
}

export function ExtensionsDialog({ project, tab: initial, close, choose }: {
  project: Project; tab: 'skills' | 'plugins'; close(): void; choose(name: string): void;
}) {
  const { workspaceId, settings } = project;
  const [tab, setTab] = useState<Tab>(initial);
  const [catalog, setCatalog] = useState<DesktopExtensions>();
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  async function load(request: () => Promise<DesktopExtensions | null>) {
    const revision = ++generation.current;
    setBusy(true); setError('');
    try {
      const next = await request();
      if (next && revision === generation.current) { setCatalog(next); setFilter(''); }
    } catch (reason) {
      if (revision === generation.current) setError(errorText(reason));
    } finally { if (revision === generation.current) setBusy(false); }
  }
  const refresh = () => void load(() => window.kraken.extensions(workspaceId));
  useEffect(() => {
    refresh();
    return () => { ++generation.current; };
  }, [workspaceId]);

  const kind = tab === 'plugins' ? 'plugin' : 'skill';
  const sources = catalog?.sources.filter(s => s.kind === kind) ?? [];
  const query = filter.trim().toLowerCase();
  const skills = catalog?.skills.filter(s => !query || (s.name + ' ' + s.description).toLowerCase().includes(query)) ?? [];
  const shell = settings.allowShell && settings.approval !== 'read-only';
  return <Dialog title="技能与插件" close={close}>
    <fieldset className="extensions" aria-busy={busy} disabled={busy}>
      <div className="row extension-tabs">
        {tabs.map(([id, label, Icon]) => <button key={id} className={id + '-tab'} aria-pressed={tab === id}
          onClick={() => setTab(id)}><Icon />{label}</button>)}
        <button className="icon refresh-extensions" aria-label="刷新扩展" title="刷新扩展" onClick={refresh}>
          {busy ? <LoaderCircle className="spin" /> : <RefreshCw />}
        </button>
      </div>
      <div className="row extension-controls">
        {tab === 'skills' ? <div className="input-row">
          <Search /><input type="search" aria-label="搜索技能" placeholder="按名称或描述搜索技能"
            value={filter} onChange={event => setFilter(event.target.value)} />
        </div> : <span className="ellipsis" title={project.path}>{project.name} · {sources.length} 个{kind === 'plugin' ? '插件' : '技能目录'}</span>}
        <button className={'secondary add-' + kind} onClick={() => void load(() => window.kraken.addExtension(workspaceId, kind))}>
          <Plus />{kind === 'plugin' ? '添加本地插件' : '添加技能'}
        </button>
      </div>
      {error && <p className="warning" role="alert"><CircleAlert />{error}</p>}
      {!!catalog?.diagnostics.length && <details className="extension-alerts">
        <summary className="warning">扩展提示 · {catalog.diagnostics.length}</summary>
        {catalog.diagnostics.map((message, i) => <p key={i} className="warning">{message}</p>)}
      </details>}
      {catalog && <div className="extension-list" key={tab}>
        {tab === 'skills' ? <>
          {skills.map(skill => <button className="skill-choice" key={skill.name} data-skill={skill.name}
            onClick={() => choose(skill.name)} title={skill.path}>
            <span>
              <strong>${skill.name}</strong>
              <span className="skill-description">{skill.description}</span>
            </span>
            <small>{skill.plugin ? '插件' : skill.path.startsWith('.agents/skills/') ? '项目' : '本地'}</small>
            <ArrowUpLeft />
          </button>)}
          {!skills.length && <div className="extension-empty"><BookOpen />
            <strong>{query ? '没有匹配的技能' : '还没有可用技能'}</strong>
            <p>{query ? '试试其他名称或描述。' : '项目内的 .agents/skills/ 会自动加载，也可以添加本地技能或插件。'}</p>
          </div>}
        </> : <>
          {sources.map(source => <SourceRow key={source.id} source={source} catalog={catalog} choose={choose}
            change={action => void load(() => window.kraken.changeExtension(workspaceId, source.id, action))} />)}
          {!sources.length && <div className="extension-empty">
            {kind === 'plugin' ? <Puzzle /> : <Folder />}
            <strong>{kind === 'plugin' ? '还没有添加本地插件' : '还没有添加外部技能目录'}</strong>
            <p>{kind === 'plugin' ? '选择包含 Agent Plugins v1 清单或 .codex-plugin/plugin.json 的文件夹。' :
              '选择 SKILL.md 或包含技能的文件夹。项目内自动发现的技能无需添加。'}</p>
          </div>}
        </>}
      </div>}
      <p className="extension-hint">
        {tab === 'skills' ? settings.provider === 'demo'
          ? '离线 Demo 可在空草稿中选择技能，用 /skill 读取正文。'
          : '点击技能插入当前草稿，也可以在输入框键入 $ 查找。发送后模型会收到所选技能的内容。'
          : tab === 'plugins' ? shell
            ? 'Hooks 和 MCP 可在本机执行命令，当前权限为「' + permissions[settings.approval] + '」。请仅启用信任的插件。'
            : '当前权限禁止执行命令。插件技能仍可使用，运行命令 Hook 或 MCP 需调整项目设置。'
          : '技能目录只对当前项目生效。停用或移除不会修改本地文件。'}
      </p>
    </fieldset>
  </Dialog>;
}
