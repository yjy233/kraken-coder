import { params, str, type Tool } from './registry.js';

/** Source stays on the original tool call so history can rebuild a card without a second copy. */
export const canvasTool: Tool = {
  name: 'render_canvas', effect: 'state',
  description: 'Present a self-contained Canvas card. Use SVG with a viewBox for diagrams, HTML (960 × 640) for layouts, Markdown for documents or code with an optional language. For clickable HTML cards wrap each whole item in <a href="https://..."> using the actual absolute article URL. Only user clicks can open HTTP(S) links. No scripts, event handlers, remote assets or forms. This does not write a file. Do not repeat the source in your answer.',
  parameters: params({
    title: str(120), format: { type: 'string', enum: ['html', 'svg', 'markdown', 'code'] },
    content: str(60_000), language: str(32),
  }, ['title', 'format', 'content']),
  async prepare({ title, format, content }) {
    if (!String(title).trim() || !String(content).trim()) throw new Error('Canvas title and content must not be blank');
    return { preview: String(title), async run() { return { rendered: true, format }; } };
  },
};
