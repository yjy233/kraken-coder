import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { params, str, type Tool } from './registry.js';
import { Workspace, forbidden } from './workspace.js';

const maxBytes = 10 * 1024 * 1024;
function imageType(bytes: Buffer): string {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (bytes.toString('ascii', 0, 2) === 'BM') return 'bmp';
  if (bytes.toString('ascii', 4, 12) === 'ftypavif') return 'avif';
  throw new Error('仅支持 PNG、JPEG、WebP、GIF、AVIF 或 BMP 图片');
}

export function imagePath(input: string): string {
  if (typeof input !== 'string' || !input || input.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(input)) throw new Error('图片路径无效');
  const path = input.startsWith('file:///') ? fileURLToPath(input) : input;
  if (/[\p{Cc}\p{Cf}]/u.test(path) || path.startsWith('//') || path.startsWith('\\') ||
      (!isAbsolute(path) && /^[a-z][a-z0-9+.-]*:/i.test(path)) || path.split(/[\\/]/).some(p => p === '..' || forbidden(p))) {
    throw new Error('不支持该图片路径');
  }
  return path;
}

/** Read only a bounded regular file. UI-only payloads never enter the tool result or journal. */
export async function localImage(root: string, input: string, outsideApproved = false): Promise<{ data?: string; outside?: boolean }> {
  const path = imagePath(input);
  const workspace = await Workspace.open(root);
  const rel = relative(workspace.root, resolve(workspace.root, path));
  const outside = isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
  // Never probe for existence outside the workspace until a desktop user explicitly agrees.
  if (outside && !outsideApproved) return { outside: true };
  const full = outside ? path : await workspace.path(rel.split(sep).join('/'));
  const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > maxBytes) throw new Error('请选择不超过 10 MB 的普通图片文件');
    const data = Buffer.alloc(stat.size);
    let at = 0;
    while (at < data.length) {
      const { bytesRead } = await file.read(data, at, data.length - at, at);
      if (!bytesRead) throw new Error('图片已发生变化，请重新加载');
      at += bytesRead;
    }
    return { data: 'data:image/' + imageType(data) + ';base64,' + data.toString('base64') };
  } finally { await file.close(); }
}

export const imageTool: Tool = {
  name: 'show_image', effect: 'read',
  description: 'Display a local PNG, JPEG, GIF, WebP, AVIF or BMP in the conversation (max 10 MB). Prefer a workspace-relative path. External paths require desktop user confirmation. The model receives only the path, never the pixels.',
  parameters: params({ path: str(4096), title: str(160) }, ['path']),
  async prepare({ path, title }) {
    const name = imagePath(String(path));
    return { preview: name, async run() { return { path: name, title }; } };
  },
};
