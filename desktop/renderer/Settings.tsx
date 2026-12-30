import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, CircleAlert, Eye, EyeOff, LoaderCircle, X } from 'lucide-react';
import type { ProjectView, Settings } from '../shared.js';
import { OPENROUTER_DEFAULT_MODEL } from '../../src/providers/profiles.js';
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
  'ask': '写入文件或运行命令前，先向你确认。',
  'read-only': '仅读取文件和更新计划，禁止写入与命令执行。',
  'auto-review': '模型会自动审核操作，无法判断时再向你确认。',
  'workspace-write': '可直接修改项目文件，运行命令前需要你确认。',
  'full-auto': '文件修改和已启用的命令将直接执行，无需确认。',
};
const providers = [
  { name: '离线 Demo', provider: 'demo', url: '' },
  { name: '火山方舟', provider: 'compatible', url: 'https://ark.cn-beijing.volces.com/api/v3' },
  { name: 'OpenRouter', provider: 'compatible', url: 'https://openrouter.ai/api/v1' },
  { name: 'OpenAI 兼容接口', provider: 'compatible', url: '' },
  { name: 'Responses API', provider: 'responses', url: 'https://api.openai.com/v1' },
] as const;

export function SettingsDialog({ view, close, saved }: {
  view: ProjectView; close: () => void; saved: (view: ProjectView) => Promise<void>;
}) {
  const { settings: initial, workspaceId } = view.project;
  const [settings, setSettings] = useState(initial);
  const [source, setSource] = useState(() => initial.provider === 'demo' ? 0 : initial.provider === 'responses' ? 4 :
    providers.findIndex(p => p.url === initial.baseUrl && p.provider === 'compatible') > 0
      ? providers.findIndex(p => p.url === initial.baseUrl && p.provider === 'compatible') : 3);
  const [key, setKey] = useState('');
  const [forget, setForget] = useState(false), [visible, setVisible] = useState(false);
  const [saving, setSaving] = useState(false), [loading, setLoading] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const [error, setError] = useState('');
  const matches = settings.provider === initial.provider && settings.baseUrl === initial.baseUrl;
  const stored = matches && view.hasKey;
  const demo = settings.provider === 'demo';
  const catalogRequest = useRef(0);
  function update(changes: Partial<Settings>) {
    if (changes.baseUrl !== undefined || changes.provider !== undefined) {
      setKey(''); setVisible(false); setForget(false);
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
      const models = await window.kraken.listModels(workspaceId, settings.baseUrl.trim(), key.trim() || undefined);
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
      const result = await window.kraken.saveSettings(workspaceId, submitted, forget ? '' : key.trim() || undefined);
      await saved(result);
      close();
    } catch (error) { setError(errorText(error)); setSaving(false); }
  }
  return <Dialog title="项目设置" close={() => { if (!saving) close(); }}>
    <form onSubmit={event => { event.preventDefault(); void submit(); }}>
      <fieldset disabled={saving}>
        <div className="form-section">
          <label>模型服务
            <select value={source} onChange={event => {
              const index = Number(event.target.value), selected = providers[index]!;
              setSource(index);
              const same = index === 3 && initial.provider === 'compatible' || index === 4 && initial.provider === 'responses';
              update({ provider: selected.provider, baseUrl: same ? initial.baseUrl : selected.url,
                model: same || selected.url === initial.baseUrl ? initial.model : index === 2 ? OPENROUTER_DEFAULT_MODEL : '' });
            }}>{providers.map((p, index) => <option key={p.name} value={index}>{p.name}</option>)}</select>
          </label>
          {demo ? <p>使用 /agents 体验并行子任务，也可用 /files、/read 和 /search 浏览项目。离线模式不会调用在线模型。</p> : <>
            <label>接口地址
              <input type="url" required placeholder="https://…/v1" value={settings.baseUrl}
                readOnly={source === 1 || source === 2} onChange={event => update({ baseUrl: event.target.value })} />
            </label>
            <label>API Key
              <span className="input-row">
                <input type={visible ? 'text' : 'password'} autoComplete="off" spellCheck={false} value={key} disabled={forget}
                  placeholder={stored ? '已配置，留空保留原密钥' : '输入服务商提供的密钥'}
                  onChange={event => { invalidate(); setKey(event.target.value); }} />
                <button type="button" className="icon" aria-label={visible ? '隐藏密钥' : '显示密钥'} onClick={() => setVisible(v => !v)}>
                  {visible ? <EyeOff /> : <Eye />}
                </button>
              </span>
            </label>
            {stored && <label className="checkbox">
              <input type="checkbox" checked={forget} onChange={e => { invalidate(); setKey(''); setForget(e.target.checked); }} />
              删除已保存的密钥
            </label>}
            {view.temporaryKey && matches && <p>系统安全存储不可用，当前密钥仅在本次运行期间有效。</p>}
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
        </div>
        <div className="form-section">
          <label>工具权限
            <select value={settings.approval} onChange={e => update({ approval: e.target.value as Settings['approval'] })}>
              {Object.entries(permissions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </select>
          </label>
          <p>{help[settings.approval]}</p>
          <label className="checkbox">
            <input type="checkbox" checked={settings.allowShell} onChange={event => update({ allowShell: event.target.checked })} />
            允许在本机运行 Shell 命令
          </label>
          {settings.allowShell && <p className="warning">Shell 命令、插件 Hook 和本地 MCP 将按项目权限以你的系统账号执行，可能访问项目外的文件。</p>}
        </div>
        {error && <p className="warning"><CircleAlert /> {error}</p>}
        <div className="dialog-actions">
          <button className="secondary" type="button" onClick={close}>取消</button>
          <button className="primary" type="submit" disabled={loading}>{saving ? <LoaderCircle className="spin" /> : <Check />}保存设置</button>
        </div>
      </fieldset>
    </form>
  </Dialog>;
}
