import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, CircleAlert, Eye, EyeOff, Folder, Globe, LoaderCircle, X } from 'lucide-react';
import type { KeyStatus, ModelConfig, ProjectView, Settings } from '../shared.js';
import { OPENROUTER_DEFAULT_MODEL } from '../../src/providers/profiles.js';
import { efforts, windows, windowLabel } from './ContextUsage.js';
import { errorText } from './useWorkspace.js';

export function Dialog({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === ref.current) close(); }}>
    <div className="dialog-body">
      <div className="dialog-title"><h2>{title}</h2><button aria-label="关闭" className="icon" onClick={close}><X /></button></div>
      {children}
    </div>
  </dialog>;
}

export const permissions = {
  'ask': '每次询问', 'read-only': '只读', 'auto-review': '自动审核', 'workspace-write': '工作区可写', 'full-auto': '完全权限',
};
const help: Record<Settings['approval'], string> = {
  'ask': '写入文件、运行命令或操作浏览器前，先向你确认。',
  'read-only': '仅读取文件和更新计划，禁止写入、运行命令和操作浏览器。',
  'auto-review': '模型自动审核文件修改和命令，无法判断时向你确认。浏览器操作逐次确认。',
  'workspace-write': '可直接修改项目文件，运行命令和操作浏览器前需要你确认。',
  'full-auto': '文件修改、已启用的命令、内置浏览器和外部 Chrome 操作将直接执行。页面内容会发送给模型。',
};
const providers = [
  { name: '离线 Demo', provider: 'demo', url: '' },
  { name: '火山方舟', provider: 'compatible', url: 'https://ark.cn-beijing.volces.com/api/v3' },
  { name: 'OpenRouter', provider: 'compatible', url: 'https://openrouter.ai/api/v1' },
  { name: 'OpenAI 兼容接口', provider: 'compatible', url: '' },
  { name: 'Responses API', provider: 'responses', url: 'https://api.openai.com/v1' },
] as const;

function providerIndex(config: ModelConfig) {
  if (config.provider === 'demo') return 0;
  if (config.provider === 'responses') return 4;
  const index = providers.findIndex(p => p.url === config.baseUrl && p.provider === 'compatible');
  return index > 0 ? index : 3;
}

export function SettingsDialog({ view, close, saved, contextOnly }: {
  view: ProjectView; contextOnly: boolean; close: () => void; saved: (view: ProjectView) => Promise<void>;
}) {
  const { settings: initial, workspaceId } = view.project;
  const [settings, setSettings] = useState(initial);
  const [global, setGlobal] = useState(!!view.project.useGlobalModel);
  const base = global ? view.globalModel ?? view.localModel : view.localModel;
  const windowField = useRef<HTMLSelectElement>(null);
  useEffect(() => { if (contextOnly) windowField.current?.focus(); }, [contextOnly]);
  const [customWindow, setCustomWindow] = useState(!!initial.contextWindowTokens && !windows.includes(initial.contextWindowTokens));
  const [adjustFallback, setAdjustFallback] = useState(false);
  const tokens = settings.contextWindowTokens;
  const percent = Math.round(settings.contextCompactRatio * 100);
  const windowMode = customWindow ? 'custom' : tokens === null ? 'auto' : tokens === 0 ? 'chars' : String(tokens);

  const [source, setSource] = useState(() => providerIndex(initial));
  const [key, setKey] = useState('');
  const [copy, setCopy] = useState(false);
  const [forget, setForget] = useState(false), [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false), [loading, setLoading] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [error, setError] = useState('');
  const sameEndpoint = settings.provider === initial.provider && settings.baseUrl === initial.baseUrl;
  const active = global === !!view.project.useGlobalModel && sameEndpoint;
  const canCopy = global && !view.project.useGlobalModel && sameEndpoint && view.hasKey;
  const [lookup, setLookup] = useState<{ global: boolean; endpoint: string; status: KeyStatus }>();
  const endpoint = settings.baseUrl.trim();
  const status = active ? view : lookup?.global === global && lookup.endpoint === endpoint ? lookup.status : undefined;
  const stored = status?.hasKey;
  const demo = settings.provider === 'demo';
  const requiresKey = source === 1 || source === 2 || source === 4;
  const changeGlobal = global && (!view.globalModel || settings.provider !== base.provider || endpoint !== base.baseUrl ||
    settings.model.trim() !== base.model || !!key.trim() || copy || forget);
  useEffect(() => {
    if (active || contextOnly || demo || !endpoint) return;
    let live = true;
    const timer = setTimeout(() => {
      void window.kraken.keyStatus(workspaceId, endpoint, global).then(status => {
        if (live) setLookup({ global, endpoint, status });
      }).catch(() => { if (live) setLookup(undefined); });
    }, 100);
    return () => { live = false; clearTimeout(timer); };
  }, [workspaceId, active, contextOnly, demo, endpoint, global]);
  const catalogRequest = useRef(0);
  function selectScope(next: boolean) {
    if (next === global) return;
    const config = next ? view.globalModel ?? view.localModel : view.localModel;
    setGlobal(next);
    setSource(providerIndex(config));
    update(config);
  }
  function update(changes: Partial<Settings>) {
    if (changes.baseUrl !== undefined || changes.provider !== undefined) {
      setKey(''); setVisible(false); setForget(false); setCopy(false);
      invalidate();
    }
    setSettings(old => ({ ...old, ...changes }));
  }
  function invalidate() {
    ++catalogRequest.current; setLoading(false); setModels([]); setError('');
  }
  async function listModels() {
    const request = ++catalogRequest.current;
    setLoading(true); setError('');
    try {
      const models = await window.kraken.listModels(workspaceId, endpoint, key.trim() || undefined, global && !copy);
      if (request !== catalogRequest.current) return;
      setModels(models);
      if (!models.length) setError('未发现可用模型，请手动填写模型 ID。');
    } catch (error) { if (request === catalogRequest.current) setError(errorText(error)); }
    finally { if (request === catalogRequest.current) setLoading(false); }
  }
  async function submit() {
    setSaving(true); setError('');
    try {
      const submitted = { ...settings, model: demo ? '' : settings.model.trim(), baseUrl: demo ? '' : settings.baseUrl.trim() };
      const mode = !global ? 'project' : changeGlobal ? 'setGlobal' : 'global';
      const result = await window.kraken.saveSettings(workspaceId, submitted, forget ? '' : key.trim() || undefined, mode, copy);
      await saved(result);
      close();
    } catch (error) { setError(errorText(error)); setSaving(false); }
  }
  return <Dialog title={contextOnly ? '上下文窗口' : '项目设置'} close={() => { if (!saving) close(); }}>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <fieldset disabled={saving}>
        {!contextOnly && <div className="form-section">
          <div className="model-scope" role="group" aria-label="模型配置范围">
            <button type="button" data-scope="global" aria-pressed={global} onClick={() => selectScope(true)}><Globe />全局默认</button>
            <button type="button" data-scope="project" aria-pressed={!global} onClick={() => selectScope(false)}><Folder />项目独立</button>
          </div>
          <p>{global ? '新项目和跟随全局的项目共用模型服务、模型 ID 和密钥。' :
            view.globalModel ? '仅此项目使用以下模型和密钥。切回全局默认时会保留独立配置。' : '仅此项目使用。切换到「全局默认」可为新项目配置模型。'}</p>
          <label>模型服务
            <select aria-label="模型服务" value={source} onChange={event => {
              const index = Number(event.target.value), selected = providers[index]!;
              setSource(index);
              const same = index === 3 && base.provider === 'compatible' || index === 4 && base.provider === 'responses';
              update({ provider: selected.provider, baseUrl: same ? base.baseUrl : selected.url,
                model: same || selected.url === base.baseUrl ? base.model : index === 2 ? OPENROUTER_DEFAULT_MODEL : '' });
            }}>{providers.map((p, index) => <option key={p.name} value={index}>{p.name}</option>)}</select>
          </label>
          {demo ? <p>使用 /agents 体验并行子任务，也可用 /files、/read 和 /search 浏览项目。离线模式不会调用在线模型。</p> : <>
            <label>接口地址
              <input type="url" required placeholder="https://…/v1" value={settings.baseUrl}
                readOnly={source === 1 || source === 2} onChange={event => update({ baseUrl: event.target.value })} />
            </label>
            <label>API Key
              <span className="input-row">
                <input type={visible ? 'text' : 'password'} autoComplete="off" spellCheck={false} value={key} disabled={forget || copy}
                  placeholder={copy ? '使用当前项目已保存的密钥' : stored ? '已配置，留空保留原密钥' : '输入服务商提供的密钥'}
                  onChange={event => { invalidate(); setKey(event.target.value); }} />
                <button type="button" className="icon" aria-label={visible ? '隐藏密钥' : '显示密钥'} onClick={() => setVisible(v => !v)}>
                  {visible ? <EyeOff /> : <Eye />}
                </button>
              </span>
            </label>
            {canCopy && <label className="checkbox">
              <input type="checkbox" data-copy-project-key checked={copy} onChange={e => {
                invalidate(); setKey(''); setForget(false); setVisible(false); setCopy(e.target.checked);
              }} />
              {stored ? '用当前项目的密钥替换全局密钥' : '将当前项目的密钥复制为全局密钥'}
            </label>}
            {!copy && (stored || status?.keyUnavailable && !requiresKey) && <label className="checkbox">
              <input type="checkbox" checked={forget} onChange={e => { invalidate(); setKey(''); setForget(e.target.checked); }} />
              {global ? '删除全局密钥，影响所有跟随项目' : status?.keyUnavailable ? '清除密钥记录并使用匿名访问' : '删除已保存的密钥'}
            </label>}
            {status && !stored && !forget && !copy && !key.trim() &&
              (requiresKey || status.keyUnavailable ? <p>此接口需要可用的 API Key，请填写密钥{canCopy ? '或勾选复制项目密钥' : ''}。</p> :
                global && <p>此接口尚无全局密钥，留空时将匿名请求。{canCopy && '也可勾选复制当前项目的密钥。'}</p>)}
            {status?.temporaryKey && !copy && !forget && <p>系统安全存储不可用，当前密钥仅在本次运行期间有效。</p>}
            <label>模型 ID
              <span className="input-row">
                <input list="catalog" autoComplete="off" placeholder="输入模型 ID 或从列表选择" required
                  value={settings.model} onChange={e => update({ model: e.target.value })} />
                <button type="button" className="secondary" onClick={() => void listModels()} disabled={loading || forget || !settings.baseUrl}>
                  {loading && <LoaderCircle className="spin" />} 获取列表
                </button>
              </span>
            </label>
            {source === 2 && settings.model !== OPENROUTER_DEFAULT_MODEL && <button type="button" className="secondary"
              onClick={() => update({ model: OPENROUTER_DEFAULT_MODEL })}>使用 DeepSeek V4.1 Flash 1214</button>}
            {models.length > 0 && <div className="catalog">
              <ChevronDown /><select aria-label="模型列表" value="" onChange={e => { if (e.target.value) update({ model: e.target.value }); }}>
                <option value="">从 {models.length} 个模型中选择</option>
                {models.map(model => <option key={model} value={model}>{model}</option>)}
              </select>
            </div>}
          </>}
        </div>}
        <div className="form-section">
          {!contextOnly && global && <h3 className="project-tuning">仅对当前项目生效</h3>}
          {contextOnly && <p>按项目保存，从下一轮对话生效。</p>}
          <div className="model-controls">
            {!demo && <label>推理强度
              <select aria-label="推理强度" value={settings.reasoningEffort}
                onChange={e => update({ reasoningEffort: e.target.value as Settings['reasoningEffort'] })}>
                {Object.entries(efforts).map(([value, label]) => <option key={value} value={value}>
                  {value === 'auto' ? '模型默认' : label + ' · ' + value}
                </option>)}
              </select>
            </label>}
            <label>最大上下文窗口
              <select ref={windowField} aria-label="最大上下文窗口" value={windowMode} onChange={e => {
                const value = e.target.value;
                setCustomWindow(value === 'custom');
                update({ contextWindowTokens: value === 'auto' ? null : value === 'chars' ? 0 :
                  value === 'custom' ? tokens || 131_072 : Number(value) });
              }}>
                <option value="auto">自动识别</option>
                {windows.map(n => <option key={n} value={n}>{windowLabel(n)} tokens</option>)}
                <option value="custom">自定义 tokens</option>
                <option value="chars">按字符数限制</option>
              </select>
            </label>
          </div>
          {customWindow && <label>最大上下文窗口（tokens）
            <input type="number" min={1} max={Number.MAX_SAFE_INTEGER} required value={tokens || ''}
              onChange={e => update({ contextWindowTokens: Number(e.target.value) })} />
          </label>}
          {windowMode !== 'chars' && !(demo && windowMode === 'auto') && <label className="compression-ratio">自动压缩阈值
            <input type="range" aria-label="自动压缩阈值" aria-valuetext={percent + '%'} min={10} max={95}
              value={percent} onChange={e => update({ contextCompactRatio: Number(e.target.value) / 100 })} />
            <output>{percent}%</output>
          </label>}
          {windowMode === 'auto' && <p>
            {demo ? '离线 Demo 自动模式使用 ' : '无法识别且没有模型预设时使用 '}{settings.contextChars.toLocaleString('en-US')} 字符。
            <button className="budget-edit" type="button" aria-expanded={adjustFallback}
              onClick={() => setAdjustFallback(!adjustFallback)}>{adjustFallback ? '收起' : '调整备用预算'}</button>
          </p>}
          {(windowMode === 'chars' || (windowMode === 'auto' && adjustFallback)) && <label>本地字符预算
            <input type="number" required min={1000} max={2_000_000} value={settings.contextChars || ''}
              onChange={e => update({ contextChars: Number(e.target.value) })} />
          </label>}
          {(!demo && settings.reasoningEffort !== 'auto' || !!tokens) && <p>
            {!demo && '请按模型支持的档位和窗口选择。'}
            {!!tokens && '预计用到 ' + Math.floor(tokens * settings.contextCompactRatio).toLocaleString('en-US') + ' tokens 时自动压缩。'}
          </p>}
        </div>
        {!contextOnly && <div className="form-section">
          <label>工具权限
            <select aria-label="工具权限" value={settings.approval} onChange={e => update({ approval: e.target.value as Settings['approval'] })}>
              {Object.entries(permissions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <p>{help[settings.approval]}</p>
          <label className="checkbox">
            <input type="checkbox" checked={settings.allowShell} onChange={event => update({ allowShell: event.target.checked })} />
            允许在本机运行 Shell 命令
          </label>
          {settings.allowShell && <p className="warning">Shell 命令、插件 Hook 和本地 MCP 将按项目权限以你的系统账号执行，可能访问项目外的文件。</p>}
        </div>}
        {error && <p className="warning"><CircleAlert /> {error}</p>}
        <div className="dialog-actions">
          <button className="secondary" type="button" onClick={close}>取消</button>
          <button className="primary" type="submit" disabled={loading}>{saving ? <LoaderCircle className="spin" /> : <Check />}
            {changeGlobal ? view.globalModel ? '更新全局默认' : '设为全局默认' : global && !view.project.useGlobalModel ? '使用全局默认' : '保存设置'}
          </button>
        </div>
      </fieldset>
    </form>
  </Dialog>;
}
