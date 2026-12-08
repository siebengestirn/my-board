/**
 * @fileoverview Google Takeout stores note bodies as Google-Docs-flavoured HTML. My Board
 * stores Markdown, so this converts the formatting Keep exports
 * (bold, italic, underline, strike, headings, links, lists, code) without
 * pulling in a full HTML sanitiser or a dependency.
 */

interface WalkContext {
  listDepth: number;
  orderedIndex: number[];
  inPre: boolean;
  active: Set<string>;
}

function styleFlag(style: CSSStyleDeclaration | undefined, property: string): string {
  if (!style) return '';
  return (style.getPropertyValue(property) || '').toLocaleLowerCase();
}

function numericWeight(value: string): number {
  if (value === 'bold' || value === 'bolder') return 700;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : 400;
}

function wrap(
  text: string,
  open: string,
  close: string,
  context: WalkContext,
  key: string,
): string {
  if (!text.trim() || context.active.has(key)) return text;
  context.active.add(key);
  const trimmedStart = text.match(/^\s*/)?.[0] ?? '';
  const trimmedEnd = text.match(/\s*$/)?.[0] ?? '';
  const core = text.slice(trimmedStart.length, text.length - trimmedEnd.length);
  if (!core) {
    context.active.delete(key);
    return text;
  }
  const wrapped = `${trimmedStart}${open}${core}${close}${trimmedEnd}`;
  context.active.delete(key);
  return wrapped;
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => (line.trim() ? prefix + line.replace(/^\s+/, '') : line))
    .join('\n');
}

function walk(node: Node, context: WalkContext): string {
  if (node.nodeType === 3) {
    const value = (node.nodeValue ?? '').replace(/\u00a0/g, ' ');
    if (context.inPre) return value;
    return value.replace(/[ \t\r\n]+/g, ' ');
  }
  if (node.nodeType !== 1) return '';

  const element = node as HTMLElement;
  const tag = element.tagName.toLocaleLowerCase();
  if (tag === 'script' || tag === 'style' || tag === 'head' || tag === 'meta') return '';

  const children = () =>
    Array.from(element.childNodes)
      .map((child) => walk(child, context))
      .join('');

  switch (tag) {
    case 'br':
      return '\n';
    case 'hr':
      return '\n---\n';
    case 'p':
    case 'div':
    case 'section':
    case 'article': {
      const content = children().trim();
      return content ? `\n${content}\n` : '\n';
    }
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number(tag.slice(1));
      const content = children().trim();
      return content ? `\n${'#'.repeat(level)} ${content}\n` : '';
    }
    case 'blockquote': {
      const content = children().trim();
      return content ? `\n${prefixLines(content, '> ')}\n` : '';
    }
    case 'pre': {
      const wasInPre = context.inPre;
      context.inPre = true;
      const content = children().replace(/^\n+|\n+$/g, '');
      context.inPre = wasInPre;
      return `\n\`\`\`\n${content}\n\`\`\`\n`;
    }
    case 'code': {
      if (context.inPre) return children();
      return wrap(children(), '`', '`', context, 'code');
    }
    case 'strong':
    case 'b':
      return wrap(children(), '**', '**', context, 'bold');
    case 'em':
    case 'i':
      return wrap(children(), '*', '*', context, 'italic');
    case 'u':
      return wrap(children(), '<u>', '</u>', context, 'underline');
    case 's':
    case 'strike':
    case 'del':
      return wrap(children(), '~~', '~~', context, 'strike');
    case 'mark':
      return wrap(children(), '==', '==', context, 'highlight');
    case 'a': {
      const content = children();
      const href = element.getAttribute('href') ?? '';
      if (!/^(https?:|mailto:|obsidian:)/i.test(href)) return content;
      const label = content.trim() || href;
      return `[${label}](${href.replace(/\s/g, '%20')})`;
    }
    case 'img': {
      const src = element.getAttribute('src') ?? '';
      if (!src || src.startsWith('data:')) return '';
      const alt = element.getAttribute('alt') ?? 'image';
      return `![${alt}](${src})`;
    }
    case 'ul':
    case 'ol': {
      context.listDepth += 1;
      const ordered = tag === 'ol';
      context.orderedIndex.push(0);
      const items: string[] = [];
      for (const child of Array.from(element.children)) {
        if (child.tagName.toLocaleLowerCase() !== 'li') continue;
        context.orderedIndex[context.orderedIndex.length - 1] += 1;
        const marker = ordered ? `${context.orderedIndex[context.orderedIndex.length - 1]}.` : '-';
        const indent = '  '.repeat(Math.max(0, context.listDepth - 1));
        const content = walk(child, context)
          .trim()
          .replace(/\n{3,}/g, '\n\n');
        const [first, ...rest] = content.split('\n');
        items.push(`${indent}${marker} ${first}`);
        for (const line of rest) {
          if (!line.trim()) continue;
          items.push(`${indent}${' '.repeat(marker.length + 1)}${line.trim()}`);
        }
      }
      context.orderedIndex.pop();
      context.listDepth -= 1;
      return `\n${items.join('\n')}\n`;
    }
    case 'li':
      return children();
    case 'span': {
      let content = children();
      const style = element.style;
      const weight = numericWeight(styleFlag(style, 'font-weight'));
      const fontStyle = styleFlag(style, 'font-style');
      const decoration =
        styleFlag(style, 'text-decoration') + ' ' + styleFlag(style, 'text-decoration-line');
      const background = styleFlag(style, 'background-color');
      if (weight >= 600) content = wrap(content, '**', '**', context, 'bold');
      if (fontStyle.includes('italic')) content = wrap(content, '*', '*', context, 'italic');
      if (decoration.includes('underline'))
        content = wrap(content, '<u>', '</u>', context, 'underline');
      if (decoration.includes('line-through'))
        content = wrap(content, '~~', '~~', context, 'strike');
      if (background && !/transparent|rgba\(0, 0, 0, 0\)|initial|inherit/.test(background)) {
        content = wrap(content, '==', '==', context, 'highlight');
      }
      return content;
    }
    default:
      return children();
  }
}

/** Converts Google Keep HTML note bodies to Markdown. */
export function htmlToMarkdown(html: string): string {
  if (!html) return '';
  let documentNode: Document;
  try {
    const source = /<(?:html|body)[\s>]/i.test(html)
      ? html
      : `<!doctype html><html><body>${html}</body></html>`;
    documentNode = new DOMParser().parseFromString(source, 'text/html');
  } catch {
    return html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"');
  }
  const context: WalkContext = {
    listDepth: 0,
    orderedIndex: [],
    inPre: false,
    active: new Set(),
  };
  const body = documentNode.body || documentNode.documentElement;
  const output = Array.from(body.childNodes)
    .map((child) => walk(child, context))
    .join('');
  return output
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '')
    .trim();
}

/** One Keep annotation (comment) attached to a note. */
export interface GoogleKeepAnnotation {
  title?: string;
  url?: string;
  description?: string;
  source?: string;
}

/** Renders Keep annotations as a Markdown blockquote section. */
export function annotationsToMarkdown(annotations: GoogleKeepAnnotation[]): string {
  const lines: string[] = [];
  for (const annotation of annotations) {
    const url = (annotation.url ?? '').trim();
    if (!url) continue;
    const label = (annotation.title ?? '').trim() || url;
    const description = (annotation.description ?? '').trim();
    lines.push(`- [${label}](${url})${description ? ` — ${description}` : ''}`);
  }
  return lines.length ? lines.join('\n') : '';
}
