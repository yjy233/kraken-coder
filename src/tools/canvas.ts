import { parseCanvas } from '../client/canvas.js';
import { str, type Tool } from './registry.js';

/** Source stays on the original tool call so history can rebuild a card without a second copy. */
export const canvasTool: Tool = {
  name: 'render_canvas', effect: 'state',
  description: 'Present a Canvas. Use title and type: list/cards/timeline/steps/checklist with items [{title,description,url,image}], image with src, gallery/carousel with images, map with markers [{name,lat,lng,image,url}] or GeoJSON in data, chart with chartType, labels and series [{name,data}], table with columns and rows, metrics, progress, text, heading, link, quote, callout, divider. Combine with stack/grid/tabs/accordion and blocks. Obsidian JSON Canvas accepts nodes and edges. Or use format html (960×640), svg (viewBox), markdown or code with content and optional language. Use actual absolute HTTP(S) links, including <a href="..."> for HTML. Images can use project paths, inline raster data or opt-in HTTPS. No scripts or automatic network access. Does not write files. Do not repeat source in your answer.',
  parameters: {
    type: 'object', additionalProperties: true, properties: {
      title: str(120), type: str(48), format: str(48), language: str(32), content: {}, data: {},
      items: { type: 'array', items: {}, maxItems: 500 }, blocks: { type: 'array', items: {}, maxItems: 100 },
      nodes: { type: 'array', items: {}, maxItems: 1000 }, edges: { type: 'array', items: {}, maxItems: 2000 },
    },
  },
  async prepare(args) {
    const card = parseCanvas(args);
    if (!card) throw new Error('Invalid Canvas. Check type, data, coordinates, image sources, nodes and edges, or supply a valid format and content.');
    if (!card.widget && Object.keys(args).some(key => !['title', 'format', 'type', 'language', 'content', 'text', 'code', 'data'].includes(key))) {
      throw new Error('Unexpected field for text Canvas');
    }
    return { preview: card.title, async run() { return { rendered: true, format: card.format }; } };
  },
};
