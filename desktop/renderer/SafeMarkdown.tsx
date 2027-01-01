import type { Components } from 'react-markdown';

export const safeMarkdown: Components = {
  a: ({ children, href }) => <span className="link" title={href}>{children}{href && <span className="link-url"> ({href})</span>}</span>,
  img: ({ alt }) => <span>{alt}</span>,
};
