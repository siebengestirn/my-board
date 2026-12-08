/**
 * @fileoverview LaTeX interop: .tex import to Markdown (math preserved
 * verbatim for Obsidian's renderer, lists/tables/footnotes converted,
 * simple macro expansion, \input/\include inlining through a resolver),
 * Markdown export to professional .tex (article class, booktabs
 * tables, hyperref), and BibTeX parse/build for reference notes.
 */

import { t } from './i18n';
import type { Note } from './types';
import { mimeFromName } from './util';

/** Extracts a brace-balanced group starting at the `{` at openIndex. */
function extractBraced(text: string, openIndex: number): { content: string; end: number } | null {
  if (text[openIndex] !== '{') return null;
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { content: text.slice(openIndex + 1, i), end: i + 1 };
    }
  }
  return null;
}

function skipSpace(text: string, index: number): number {
  let i = index;
  while (text[i] === ' ' || text[i] === '\n') i += 1;
  return i;
}

/** Removes unescaped % comments (to end of line), keeping \% literals. */
function stripComments(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let out = '';
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '\\' && line[i + 1] === '%') {
          out += '\\%';
          i += 1;
        } else if (line[i] === '%') {
          break;
        } else {
          out += line[i];
        }
      }
      return out;
    })
    .join('\n');
}

interface MacroDef {
  argc: number;
  body: string;
}

/** Collects simple \newcommand/\renewcommand/\def definitions and removes them. */
function collectMacros(text: string): { text: string; macros: Map<string, MacroDef> } {
  const macros = new Map<string, MacroDef>();
  let out = text;
  const extractDefs = (re: RegExp, withArgCount: boolean): void => {
    const spans: Array<[number, number]> = [];
    let match: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((match = re.exec(out)) !== null) {
      const braceIdx = out.indexOf('{', match.index + match[0].length);
      if (braceIdx === -1) continue;
      const body = extractBraced(out, braceIdx);
      if (!body) continue;
      macros.set(match[1], {
        argc: withArgCount && match[2] ? Number(match[2]) : 0,
        body: body.content,
      });
      spans.push([match.index, body.end]);
    }
    for (let i = spans.length - 1; i >= 0; i--) {
      out = out.slice(0, spans[i][0]) + out.slice(spans[i][1]);
    }
  };
  extractDefs(/\\(?:newcommand|renewcommand)\*?\s*\{(\\[A-Za-z@]+)\}\s*(?:\[(\d)\])?\s*/g, true);
  // newcommand syntax with the name in braces including the backslash:
  // the pattern above captures it with the backslash stripped below.
  for (const [key, def] of [...macros]) {
    if (key.startsWith('\\')) {
      macros.set(key.slice(1), def);
      macros.delete(key);
    }
  }
  extractDefs(/\\def\s*\\([A-Za-z@]+)\s*/g, false);
  return { text: out, macros };
}

/** Expands simple user macros (bounded passes guard against loops). */
function expandMacros(text: string, macros: Map<string, MacroDef>): string {
  let out = text;
  for (let pass = 0; pass < 5; pass++) {
    let changed = false;
    for (const [name, def] of macros) {
      const needle = `\\${name}`;
      if (def.argc === 0) {
        const re = new RegExp(`\\\\${name}(?![A-Za-z@])`, 'g');
        out = out.replace(re, () => {
          changed = true;
          return def.body;
        });
      } else {
        let idx = out.indexOf(needle);
        while (idx !== -1) {
          let cursor = skipSpace(out, idx + needle.length);
          const args: string[] = [];
          let ok = true;
          for (let a = 0; a < def.argc; a++) {
            cursor = skipSpace(out, cursor);
            const arg = extractBraced(out, cursor);
            if (!arg) {
              ok = false;
              break;
            }
            args.push(arg.content);
            cursor = arg.end;
          }
          if (!ok) break;
          let replacement = def.body;
          args.forEach((arg, i) => {
            replacement = replacement.split(`#${i + 1}`).join(arg);
          });
          out = out.slice(0, idx) + replacement + out.slice(cursor);
          changed = true;
          idx = out.indexOf(needle, idx + replacement.length);
        }
      }
    }
    if (!changed) break;
  }
  return out;
}

interface InlineCtx {
  footnotes: string[];
  store: string[];
}

function stash(ctx: InlineCtx, value: string): string {
  ctx.store.push(value);
  return `\u0000${ctx.store.length - 1}\u0000`;
}

const FORMAT_COMMANDS: Record<string, (inner: string) => string> = {
  textbf: (inner) => `**${inner}**`,
  textit: (inner) => `*${inner}*`,
  emph: (inner) => `*${inner}*`,
  texttt: (inner) => `\`${inner}\``,
  textsc: (inner) => inner,
  textrm: (inner) => inner,
  textnormal: (inner) => inner,
  underline: (inner) => `<u>${inner}</u>`,
  sout: (inner) => `~~${inner}~~`,
};

/** Converts inline LaTeX (emphasis, links, math, citations) to Markdown. */
function processInline(text: string, ctx: InlineCtx): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '$') {
      const close = text.indexOf('$', i + 1);
      if (close === -1) {
        out += ch;
        i += 1;
      } else {
        out += stash(ctx, text.slice(i, close + 1));
        i = close + 1;
      }
      continue;
    }
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }
    let j = i + 1;
    let name = '';
    while (j < text.length && /[A-Za-z@]/.test(text[j])) {
      name += text[j];
      j += 1;
    }
    if (!name) {
      const symbol = text[j] ?? '';
      const escapes: Record<string, string> = {
        '%': '%',
        '&': '&',
        '#': '#',
        _: '_',
        $: '$',
        '{': '{',
        '}': '}',
        '\\': '\n',
      };
      out +=
        symbol in escapes
          ? escapes[symbol]
          : symbol === ' ' || symbol === ',' || symbol === ';' || symbol === ':'
            ? ' '
            : symbol;
      i = j + 1;
      continue;
    }
    const braced = (): { content: string; end: number } | null =>
      extractBraced(text, skipSpace(text, j));
    if (name === 'label' || name === 'ref' || name === 'eqref') {
      const arg = braced();
      if (arg) {
        if (name !== 'label') out += processInline(arg.content, ctx);
        i = arg.end;
      } else {
        i = j;
      }
      continue;
    }
    if (name === 'cite' || name === 'citep' || name === 'citet' || name === 'parencite') {
      const arg = braced();
      if (arg) {
        const keys = arg.content
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean);
        out += keys.map((k) => `[@${k}]`).join('; ');
        i = arg.end;
      } else {
        i = j;
      }
      continue;
    }
    if (name === 'footnote') {
      const arg = braced();
      if (arg) {
        ctx.footnotes.push(processInline(arg.content, ctx));
        out += `[^${ctx.footnotes.length}]`;
        i = arg.end;
      } else {
        i = j;
      }
      continue;
    }
    if (name === 'href') {
      const urlArg = braced();
      if (urlArg) {
        const textArg = extractBraced(text, skipSpace(text, urlArg.end));
        if (textArg) {
          out += `[${processInline(textArg.content, ctx)}](${urlArg.content.trim()})`;
          i = textArg.end;
          continue;
        }
      }
      i = j;
      continue;
    }
    if (name === 'url') {
      const arg = braced();
      if (arg) {
        out += `<${arg.content.trim()}>`;
        i = arg.end;
      } else {
        i = j;
      }
      continue;
    }
    if (name === 'includegraphics') {
      let cursor = skipSpace(text, j);
      if (text[cursor] === '[') {
        const close = text.indexOf(']', cursor);
        if (close !== -1) cursor = close + 1;
      }
      const arg = extractBraced(text, skipSpace(text, cursor));
      if (arg) {
        const base = arg.content.trim().split('/').pop() ?? arg.content.trim();
        out += `![[${base}]]`;
        i = arg.end;
      } else {
        i = j;
      }
      continue;
    }
    if (name === 'LaTeX') {
      out += 'LaTeX';
      i = j;
      continue;
    }
    if (name === 'TeX') {
      out += 'TeX';
      i = j;
      continue;
    }
    if (name === 'ldots' || name === 'dots') {
      out += '…';
      i = j;
      continue;
    }
    if (name === 'quad' || name === 'qquad') {
      out += ' ';
      i = j;
      continue;
    }
    if (name in FORMAT_COMMANDS) {
      const arg = braced();
      if (arg) {
        out += FORMAT_COMMANDS[name](processInline(arg.content, ctx));
        i = arg.end;
        continue;
      }
      i = j;
      continue;
    }
    const arg = braced();
    if (arg) {
      out += processInline(arg.content, ctx);
      i = arg.end;
    } else {
      i = j;
    }
  }
  return out;
}

const MATH_ENVS = new Set([
  'equation',
  'equation*',
  'align',
  'align*',
  'alignat',
  'alignat*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'eqnarray',
  'eqnarray*',
  'displaymath',
]);
const LIST_ENVS = new Set(['itemize', 'enumerate', 'description']);
const VERBATIM_ENVS = new Set(['verbatim', 'lstlisting', 'Verbatim', 'minted', 'alltt']);

function isTabularEnv(env: string): boolean {
  return env === 'longtable' || env.startsWith('tabular');
}

/** Split table cells without requiring regex lookbehind (older iOS WebViews). */
export function splitUnescapedAmpersand(row: string): string[] {
  const cells: string[] = [];
  let current = '';
  let precedingSlashes = 0;
  for (const ch of row) {
    if (ch === '&' && precedingSlashes % 2 === 0) {
      cells.push(current);
      current = '';
      precedingSlashes = 0;
      continue;
    }
    current += ch;
    precedingSlashes = ch === '\\' ? precedingSlashes + 1 : 0;
  }
  cells.push(current);
  return cells;
}

/** Converts tabular content (rows split on \\, cells on &) to a Markdown table. */
function tabularToMarkdown(content: string, ctx: InlineCtx): string {
  const withoutRules = content
    .replace(/\\toprule|\\midrule|\\bottomrule|\\hline|\\cline\{[^}]*\}/g, '')
    .replace(/\\[tl]inespread\[?[^\]]*\]?/g, '');
  const rows = withoutRules
    .split('\\\\')
    .map((row) => row.trim())
    .filter((row) => row.length > 0);
  if (!rows.length) return '';
  const parsed = rows.map((row) =>
    splitUnescapedAmpersand(row).map((cell) =>
      processInline(cell.trim().replace(/\\&/g, '&'), ctx).replace(/\|/g, '\\|'),
    ),
  );
  const width = Math.max(...parsed.map((r) => r.length));
  const pad = (r: string[]): string[] =>
    [...r, ...Array<string>(Math.max(0, width - r.length)).fill('')].slice(0, width);
  const [head, ...body] = parsed;
  const separator = Array.from({ length: width }, () => '---');
  return [
    `| ${pad(head).join(' | ')} |`,
    `| ${separator.join(' | ')} |`,
    ...body.map((r) => `| ${pad(r).join(' | ')} |`),
  ].join('\n');
}

/**
 * Converts a LaTeX document to Markdown. Math ($...$, $$...$$) is
 * preserved verbatim for Obsidian's renderer. `\input`/`\include`
 * files are inlined through the optional resolver (vault-relative
 * paths); simple user macros from \newcommand/\def are expanded.
 */
export function texToMarkdown(
  rawTex: string,
  resolveInclude?: (path: string) => string | undefined,
): { title: string; markdown: string } {
  let text = rawTex.charCodeAt(0) === 0xfeff ? rawTex.slice(1) : rawTex;

  const inlineIncludes = (source: string, seen: Set<string>, depth: number): string => {
    if (depth > 5 || !resolveInclude) return source;
    return source.replace(/\\(?:input|include)\{([^}]+)\}/g, (_whole, rel: string) => {
      const key = rel.trim();
      if (seen.has(key)) return '';
      const content =
        resolveInclude(key.endsWith('.tex') ? key : `${key}.tex`) ?? resolveInclude(key);
      if (content === undefined) return '';
      seen.add(key);
      return inlineIncludes(content, seen, depth + 1);
    });
  };
  text = inlineIncludes(text, new Set(), 0);

  let docTitle = '';
  const titleMatch = /\\title\s*\{/.exec(text);
  if (titleMatch) {
    const arg = extractBraced(text, text.indexOf('{', titleMatch.index));
    if (arg) docTitle = arg.content.trim();
  }

  const ctx: InlineCtx = { footnotes: [], store: [] };

  // Verbatim and display math are protected before comment stripping and
  // macro expansion so their contents stay untouched.
  text = text.replace(
    /\\begin\{(verbatim|lstlisting|Verbatim|minted|alltt)\}(?:\[[^\]]*\])?([\s\S]*?)\\end\{\1\}/g,
    (_whole, _env: string, code: string) =>
      stash(ctx, `\`\`\`\n${code.replace(/^\n/, '').replace(/\n$/, '')}\n\`\`\``),
  );
  text = text.replace(/\\verb(.)([\s\S]*?)\1/g, (_whole, _delim: string, code: string) =>
    stash(ctx, `\`${code}\``),
  );
  text = text.replace(/\\\[([\s\S]*?)\\\]/g, (_whole, inner: string) =>
    stash(ctx, `$$${inner.trim()}$$`),
  );
  text = text.replace(/\\\(([\s\S]*?)\\\)/g, (_whole, inner: string) =>
    stash(ctx, `$${inner.trim()}$`),
  );

  text = stripComments(text);
  // Macros are collected from the whole source first so definitions in
  // the preamble (the usual place) are available in the body.
  const collected = collectMacros(text);
  text = collected.text;
  const beginDoc = text.indexOf('\\begin{document}');
  if (beginDoc !== -1) {
    const afterBegin = text.indexOf('\n', beginDoc) + 1;
    const endDoc = text.lastIndexOf('\\end{document}');
    text = text.slice(afterBegin, endDoc === -1 ? undefined : endDoc);
  }
  text = expandMacros(text, collected.macros);

  const lines = text.split('\n');
  const blocks: string[] = [];
  const kinds: string[] = [];
  const pushBlock = (blockText: string, kind = 'text'): void => {
    blocks.push(blockText);
    kinds.push(kind);
  };

  let paragraph: string[] = [];
  let itemBuffer: string | null = null;
  let itemPrefix = '';
  const envStack: string[] = [];
  const listStack: Array<{ env: string; count: number }> = [];

  const flushParagraph = (): void => {
    if (!paragraph.length) return;
    const joined = paragraph.join(' ').replace(/\s+/g, ' ').trim();
    paragraph = [];
    if (!joined) return;
    const rendered = processInline(joined, ctx)
      .replace(/[ \t]+/g, ' ')
      .trim();
    if (!rendered) return;
    if (envStack.includes('quote')) {
      pushBlock(
        rendered
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n'),
        'quote',
      );
    } else {
      pushBlock(rendered);
    }
  };
  const flushItem = (): void => {
    if (itemBuffer === null) return;
    const joined = itemBuffer.replace(/\s+/g, ' ').trim();
    itemBuffer = null;
    if (!joined) return;
    const rendered = processInline(joined, ctx)
      .replace(/[ \t]+/g, ' ')
      .trim();
    if (rendered) pushBlock(`${itemPrefix}${rendered}`, 'item');
  };

  const headingLevels: Record<string, number> = {
    chapter: 1,
    section: 1,
    subsection: 2,
    subsubsection: 3,
    paragraph: 4,
    subparagraph: 5,
  };
  const layoutOnly = new RegExp(
    '\\\\(' +
      [
        'maketitle',
        'tableofcontents',
        'noindent',
        'pagestyle',
        'thispagestyle',
        'centering',
        'smallskip',
        'medskip',
        'bigskip',
        'vspace',
        'hspace',
        'small',
        'large',
        'Large',
        'LARGE',
        'huge',
        'Huge',
        'tiny',
        'scriptsize',
        'footnotesize',
        'normalsize',
        'bfseries',
        'itshape',
        'rmfamily',
        'sffamily',
        'ttfamily',
        'em',
        'bf',
        'it',
        'rm',
        'sf',
        'tt',
      ].join('|') +
      ')\\b',
  );

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li].trim();

    const beginMatch = /^\\begin\{([^}]+)\}/.exec(line);
    if (beginMatch) {
      const env = beginMatch[1];
      if (VERBATIM_ENVS.has(env)) {
        flushParagraph();
        flushItem();
        continue;
      }
      if (MATH_ENVS.has(env) || isTabularEnv(env)) {
        flushParagraph();
        flushItem();
        let rest = line.slice(beginMatch[0].length);
        if (isTabularEnv(env)) {
          rest = rest.trim();
          if (rest.startsWith('[')) {
            const close = rest.indexOf(']');
            if (close !== -1) rest = rest.slice(close + 1);
          }
          rest = rest.trim();
          const spec = extractBraced(rest, 0);
          if (spec) rest = rest.slice(spec.end);
        }
        const collectedLines: string[] = [];
        const endToken = `\\end{${env}}`;
        let trailing = '';
        const closeOnOpeningLine = rest.indexOf(endToken);
        if (closeOnOpeningLine !== -1) {
          if (rest.slice(0, closeOnOpeningLine).trim()) {
            collectedLines.push(rest.slice(0, closeOnOpeningLine));
          }
          trailing = rest.slice(closeOnOpeningLine + endToken.length);
        } else {
          if (rest.trim()) collectedLines.push(rest);
          while (li + 1 < lines.length) {
            li += 1;
            const closeAt = lines[li].indexOf(endToken);
            if (closeAt === -1) {
              collectedLines.push(lines[li]);
              continue;
            }
            if (lines[li].slice(0, closeAt).trim()) {
              collectedLines.push(lines[li].slice(0, closeAt));
            }
            trailing = lines[li].slice(closeAt + endToken.length);
            break;
          }
        }
        const inner = collectedLines.join('\n');
        if (MATH_ENVS.has(env)) {
          const cleaned = inner.replace(/\\label\{[^}]*\}/g, '').trim();
          if (cleaned) pushBlock(stash(ctx, `$$${cleaned}$$`), 'math');
        } else {
          const table = tabularToMarkdown(inner, ctx);
          if (table) pushBlock(table, 'table');
        }
        if (trailing.trim()) {
          // Process text after the closing token as ordinary source text.
          lines[li] = trailing;
          li -= 1;
        }
        continue;
      }
      flushParagraph();
      flushItem();
      envStack.push(env);
      if (LIST_ENVS.has(env)) listStack.push({ env, count: 0 });
      continue;
    }
    const endMatch = /^\\end\{([^}]+)\}/.exec(line);
    if (endMatch) {
      flushParagraph();
      flushItem();
      const env = endMatch[1];
      const at = envStack.lastIndexOf(env);
      if (at !== -1) envStack.splice(at, 1);
      const listAt = listStack.map((e) => e.env).lastIndexOf(env);
      if (listAt !== -1) listStack.splice(listAt, 1);
      continue;
    }

    const headingMatch =
      /^\\(chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*/.exec(line);
    if (headingMatch) {
      flushParagraph();
      flushItem();
      let cursor = skipSpace(line, headingMatch[0].length);
      if (line[cursor] === '[') {
        const close = line.indexOf(']', cursor);
        if (close !== -1) cursor = close + 1;
      }
      const arg = extractBraced(line, skipSpace(line, cursor));
      const level = headingLevels[headingMatch[1]];
      const headingText = arg ? processInline(arg.content, ctx).trim() : '';
      if (headingText) pushBlock(`${'#'.repeat(level)} ${headingText}`, 'heading');
      continue;
    }

    if (/^\\(newpage|clearpage)\b/.test(line)) {
      flushParagraph();
      flushItem();
      pushBlock('---', 'rule');
      continue;
    }
    if (layoutOnly.test(line) && !line.includes('\\item')) {
      continue;
    }

    const itemMatch = /^\\item\s*(?:\[([^\]]*)\])?\s*(.*)$/.exec(line);
    if (itemMatch && listStack.length) {
      flushParagraph();
      flushItem();
      const entry = listStack[listStack.length - 1];
      const depth = listStack.length;
      const indent = '  '.repeat(depth - 1);
      if (entry.env === 'enumerate') {
        entry.count += 1;
        itemPrefix = `${indent}${entry.count}. `;
      } else if (entry.env === 'description') {
        itemPrefix = `${indent}- **${processInline(itemMatch[1] ?? '', ctx).trim()}**: `;
      } else {
        itemPrefix = `${indent}- `;
      }
      itemBuffer = itemMatch[2] ?? '';
      continue;
    }

    if (!line) continue;
    if (itemBuffer !== null) {
      itemBuffer = `${itemBuffer} ${line}`.trim();
    } else {
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushItem();

  let markdown = '';
  blocks.forEach((block, index) => {
    if (index === 0) {
      markdown = block;
      return;
    }
    const separator = kinds[index] === 'item' && kinds[index - 1] === 'item' ? '\n' : '\n\n';
    markdown += separator + block;
  });
  markdown = markdown.replace(/\n{3,}/g, '\n\n').trim();

  if (ctx.footnotes.length) {
    const defs = ctx.footnotes.map((note, i) => `[^${i + 1}]: ${note}`).join('\n');
    markdown = `${markdown}\n\n${defs}`;
  }
  const restorePattern = new RegExp(
    `${String.fromCharCode(0)}(\\d+)${String.fromCharCode(0)}`,
    'g',
  );
  markdown = markdown.replace(
    restorePattern,
    (_whole, index: string) => ctx.store[Number(index)] ?? '',
  );
  return { title: docTitle, markdown };
}

// ---------------------------------------------------------------------------
// Markdown -> LaTeX
// ---------------------------------------------------------------------------

function texEscape(text: string): string {
  return text
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/&/g, '\\&')
    .replace(/%/g, '\\%')
    .replace(/\$/g, '\\$')
    .replace(/#/g, '\\#')
    .replace(/_/g, '\\_')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/~/g, '\\textasciitilde{}')
    .replace(/\^/g, '\\textasciicircum{}');
}

function verbInline(code: string): string {
  for (const delim of ['|', '!', '#', '~', '^']) {
    if (!code.includes(delim)) return `\\verb${delim}${code}${delim}`;
  }
  return `\\texttt{${texEscape(code.replace(/[|!#~^]/g, ''))}}`;
}

interface TexInlineCtx {
  underlineDepth: number;
}

/** Converts inline Markdown to LaTeX. */
function mdInlineToTex(text: string, ctx: TexInlineCtx): string {
  let out = '';
  let i = 0;
  const plain = (segment: string): void => {
    out += texEscape(segment);
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === '`') {
      const close = text.indexOf('`', i + 1);
      if (close !== -1) {
        out += verbInline(text.slice(i + 1, close));
        i = close + 1;
      } else {
        plain(ch);
        i += 1;
      }
      continue;
    }
    if (ch === '$') {
      const close = text.indexOf('$', i + 1);
      if (close !== -1 && close > i + 1) {
        out += text.slice(i, close + 1);
        i = close + 1;
      } else {
        plain(ch);
        i += 1;
      }
      continue;
    }
    if (ch === '<') {
      const close = text.indexOf('>', i + 1);
      if (close !== -1) {
        const tag = text
          .slice(i + 1, close)
          .trim()
          .toLowerCase();
        if (/^https?:\/\//.test(tag)) {
          out += `\\url{${tag}}`;
        } else if (tag === 'u') {
          out += '\\underline{';
          ctx.underlineDepth += 1;
        } else if (tag === '/u') {
          out += '}';
          ctx.underlineDepth = Math.max(0, ctx.underlineDepth - 1);
        } else if (tag === 'br' || tag === 'br/') {
          out += ' ';
        }
        i = close + 1;
        continue;
      }
      plain(ch);
      i += 1;
      continue;
    }
    if (ch === '!' && text[i + 1] === '[') {
      if (text.startsWith('![[', i)) {
        const embedClose = text.indexOf(']]', i + 3);
        if (embedClose !== -1) {
          const target = text
            .slice(i + 3, embedClose)
            .split('|')[0]
            .trim();
          out += `\\includegraphics{${target.split('/').pop() ?? target}}`;
          i = embedClose + 2;
          continue;
        }
      }
      const closeBracket = text.indexOf(']', i + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          const target = text.slice(closeBracket + 2, closeParen).trim();
          if (/^https?:\/\//.test(target)) {
            out += `\\href{${target}}{${texEscape(text.slice(i + 2, closeBracket))}}`;
          } else {
            out += `\\includegraphics{${target.split('/').pop() ?? target}}`;
          }
          i = closeParen + 1;
          continue;
        }
      }
      if (closeBracket !== -1) {
        const target = text.slice(i + 2, closeBracket).trim();
        out += `\\includegraphics{${target.split('/').pop() ?? target}}`;
        i = closeBracket + 1;
        continue;
      }
      plain(ch);
      i += 1;
      continue;
    }
    if (ch === '[') {
      // Inline image embed ![[ handled above; here [[wikilink]] or [text](url)
      if (text.startsWith('[[', i)) {
        const close = text.indexOf(']]', i + 2);
        if (close !== -1) {
          const inner = text.slice(i + 2, close);
          const pipe = inner.indexOf('|');
          const label = pipe === -1 ? inner : inner.slice(pipe + 1);
          out += mdInlineToTex(label.replace(/\.md$/, ''), ctx);
          i = close + 2;
          continue;
        }
      }
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          const url = text.slice(closeBracket + 2, closeParen).trim();
          const label = text.slice(i + 1, closeBracket);
          out += `\\href{${url}}{${mdInlineToTex(label, ctx)}}`;
          i = closeParen + 1;
          continue;
        }
      }
      // Footnote reference [^id] without a definition: keep the label.
      if (text[i + 1] === '^') {
        const close = text.indexOf(']', i + 2);
        if (close !== -1) {
          plain(text.slice(i + 2, close));
          i = close + 1;
          continue;
        }
      }
      plain(ch);
      i += 1;
      continue;
    }
    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const marker = text.slice(i, i + 2);
      const close = text.indexOf(marker, i + 2);
      if (close !== -1) {
        out += `\\textbf{${mdInlineToTex(text.slice(i + 2, close), ctx)}}`;
        i = close + 2;
        continue;
      }
    }
    if (text.startsWith('~~', i)) {
      const close = text.indexOf('~~', i + 2);
      if (close !== -1) {
        out += `\\sout{${mdInlineToTex(text.slice(i + 2, close), ctx)}}`;
        i = close + 2;
        continue;
      }
    }
    if (text.startsWith('==', i)) {
      const close = text.indexOf('==', i + 2);
      if (close !== -1) {
        out += `\\hl{${mdInlineToTex(text.slice(i + 2, close), ctx)}}`;
        i = close + 2;
        continue;
      }
    }
    if (ch === '*' || ch === '_') {
      const close = text.indexOf(ch, i + 1);
      if (close !== -1 && close > i + 1) {
        out += `\\textit{${mdInlineToTex(text.slice(i + 1, close), ctx)}}`;
        i = close + 1;
        continue;
      }
      plain(ch);
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      plain(text[i + 1]);
      i += 2;
      continue;
    }
    plain(ch);
    i += 1;
  }
  while (ctx.underlineDepth > 0) {
    out += '}';
    ctx.underlineDepth -= 1;
  }
  return out;
}

function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\' && line[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (line[i] === '|') {
      cells.push(current);
      current = '';
    } else {
      current += line[i];
    }
  }
  cells.push(current);
  return cells
    .map((c) => c.trim())
    .filter((c, idx, arr) => !(idx === 0 && c === '') && !(idx === arr.length - 1 && c === ''));
}

function isTableSeparator(line: string): boolean {
  return /^\|?[\s:|-]+\|?$/.test(line.trim()) && line.includes('-');
}

/**
 * Converts Markdown to a professional LaTeX document (article class,
 * geometry, hyperref, booktabs tables via tabularx, listings code).
 * Math spans pass through verbatim.
 */
export function markdownToTex(markdown: string, meta: { title?: string; author?: string }): string {
  // Extract footnote definitions so references can become \footnote{}.
  const footnotes = new Map<string, string>();
  let body = markdown.replace(/^---\n[\s\S]*?\n---\n?/, '');
  body = body.replace(/^\[\^([^\]]+)\]:\s*(.+)$/gm, (_whole, id: string, def: string) => {
    footnotes.set(id, def.trim());
    return '';
  });
  if (footnotes.size) {
    body = body.replace(/\[\^([^\]]+)\]/g, (_whole, id: string) => {
      const def = footnotes.get(id);
      return def ? `\u0001FN${def}\u0002` : _whole;
    });
  }

  const inline = (segment: string): string => {
    // Footnote sentinels need their contents converted too.
    const withNotes = segment.split('\u0001FN');
    return withNotes
      .map((part, index) => {
        if (index === 0) return mdInlineToTex(part, { underlineDepth: 0 });
        const end = part.indexOf('\u0002');
        const def = end === -1 ? part : part.slice(0, end);
        const rest = end === -1 ? '' : part.slice(end + 1);
        const defText = mdInlineToTex(def, { underlineDepth: 0 });
        const restText = mdInlineToTex(rest, { underlineDepth: 0 });
        return `\\footnote{${defText}}${restText}`;
      })
      .join('');
  };

  const lines = body.split('\n');
  const out: string[] = [];
  let i = 0;
  const sectionFor = (level: number): string =>
    ['section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'paragraph'][
      Math.min(level, 6) - 1
    ] ?? 'paragraph';

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    // Fenced code.
    const fence = /^```/.exec(trimmed);
    if (fence) {
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      out.push('\\begin{lstlisting}', ...code, '\\end{lstlisting}', '');
      continue;
    }
    // Display math block.
    if (trimmed.startsWith('$$')) {
      const parts = [trimmed];
      i += 1;
      if (!trimmed.endsWith('$$') || trimmed.length <= 4) {
        while (i < lines.length && !lines[i].trim().endsWith('$$')) {
          parts.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) parts.push(lines[i]);
        i += 1;
      }
      out.push(parts.join('\n'), '');
      continue;
    }
    // Heading.
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      out.push(
        `\\${sectionFor(heading[1].length)}{${texEscape(heading[2].replace(/[*_`]/g, ''))}}`,
        '',
      );
      i += 1;
      continue;
    }
    // Thematic break.
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push('\\bigskip\\hrule\\bigskip', '');
      i += 1;
      continue;
    }
    // Table.
    if (trimmed.startsWith('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = splitTableRow(trimmed);
      const alignRow = splitTableRow(lines[i + 1]);
      const specs = alignRow.map((cell) => {
        if (/^:-+:$/.test(cell)) return 'c';
        if (/^-+:$/.test(cell)) return 'r';
        if (/^:-+$/.test(cell)) return 'l';
        return 'X';
      });
      while (specs.length < header.length) specs.push('X');
      const rows: string[][] = [header.map((c) => `\\textbf{${inline(c)}}`)];
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith('|') && lines[i].trim()) {
        rows.push(splitTableRow(lines[i]).map((c) => inline(c)));
        i += 1;
      }
      out.push(
        '\\begin{center}',
        `\\begin{tabularx}{\\textwidth}{@{}${specs.join(' ')}@{}}`,
        '\\toprule',
        `${rows[0].join(' & ')} \\\\`,
        '\\midrule',
        ...rows.slice(1).map((r) => `${r.join(' & ')} \\\\`),
        '\\bottomrule',
        '\\end{tabularx}',
        '\\end{center}',
        '',
      );
      continue;
    }
    // Blockquote.
    if (trimmed.startsWith('>')) {
      const quoted: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoted.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      out.push('\\begin{quote}', inline(quoted.join(' ').trim()), '\\end{quote}', '');
      continue;
    }
    // Lists (recursive by indentation).
    const itemRe = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
    if (itemRe.test(line)) {
      const parseList = (start: number, baseIndent: number): { tex: string[]; next: number } => {
        let j = start;
        const ordered = /^\d/.test(line.slice(baseIndent).trim());
        const tex: string[] = [ordered ? '\\begin{enumerate}' : '\\begin{itemize}'];
        while (j < lines.length) {
          const m = itemRe.exec(lines[j]);
          if (!m) break;
          const indent = m[1].length;
          if (indent < baseIndent) break;
          if (indent > baseIndent) break;
          let content = m[3];
          const task = /^\[([ xX])\]\s+(.*)$/.exec(content);
          let prefix = '';
          if (task) {
            content = task[2];
            prefix = task[1].toLowerCase() === 'x' ? '$\\boxtimes$ ' : '$\\square$ ';
          }
          const contentLines = [content];
          j += 1;
          while (j < lines.length) {
            const next = lines[j];
            if (!next.trim()) {
              // Look ahead: a deeper-indented or item line continues the list.
              let k = j + 1;
              while (k < lines.length && !lines[k].trim()) k += 1;
              if (k >= lines.length) {
                j = k;
                break;
              }
              const nm = itemRe.exec(lines[k]);
              if (nm && nm[1].length >= baseIndent) {
                j = k;
                break;
              }
              if (/^\s{2,}\S/.test(lines[k])) {
                j = k;
                continue;
              }
              j = k;
              break;
            }
            const nm = itemRe.exec(next);
            if (nm) {
              if (nm[1].length > baseIndent) {
                const nested = parseList(j, nm[1].length);
                tex.push(`\\item ${prefix}${inline(contentLines.join(' ').trim())}`);
                tex.push(...nested.tex);
                j = nested.next;
                contentLines.length = 0;
                break;
              }
              break;
            }
            if (/^\s+\S/.test(next)) {
              contentLines.push(next.trim());
              j += 1;
              continue;
            }
            break;
          }
          if (contentLines.length) {
            tex.push(`\\item ${prefix}${inline(contentLines.join(' ').trim())}`);
          }
        }
        tex.push(ordered ? '\\end{enumerate}' : '\\end{itemize}');
        return { tex, next: j };
      };
      const first = itemRe.exec(line);
      const parsed = parseList(i, first ? first[1].length : 0);
      out.push(...parsed.tex, '');
      i = parsed.next;
      continue;
    }
    // Paragraph: gather until a blank line or a block starter.
    const para: string[] = [trimmed];
    i += 1;
    while (i < lines.length) {
      const next = lines[i];
      const nt = next.trim();
      if (!nt) break;
      if (
        /^(#{1,6})\s+/.test(nt) ||
        nt.startsWith('```') ||
        nt.startsWith('$$') ||
        nt.startsWith('>') ||
        itemRe.test(next)
      )
        break;
      if (nt.startsWith('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      para.push(nt);
      i += 1;
    }
    out.push(inline(para.join(' ')), '');
  }

  const title = meta.title ? texEscape(meta.title.replace(/[*_`]/g, '')) : undefined;
  const headerLines = [
    '\\documentclass[11pt,a4paper]{article}',
    '\\usepackage[margin=1in]{geometry}',
    '\\usepackage[T1]{fontenc}',
    '\\usepackage[utf8]{inputenc}',
    '\\usepackage{lmodern}',
    '\\usepackage{amsmath}',
    '\\usepackage{amssymb}',
    '\\usepackage{tabularx}',
    '\\usepackage{booktabs}',
    '\\usepackage{graphicx}',
    '\\usepackage[normalem]{ulem}',
    '\\usepackage{soul}',
    '\\usepackage{listings}',
    '\\usepackage{xcolor}',
    '\\usepackage[hidelinks]{hyperref}',
    '\\lstset{basicstyle=\\ttfamily\\small,breaklines=true,columns=fullflexible}',
    ...(title ? [`\\title{${title}}`] : []),
    ...(meta.author ? [`\\author{${texEscape(meta.author)}}`] : []),
    '\\date{\\today}',
    '\\begin{document}',
    ...(title ? ['\\maketitle'] : []),
  ];
  return `${headerLines.join('\n')}\n${out.join('\n').trimEnd()}\n\\end{document}\n`;
}

/** Export notes as one LaTeX document, each note a section. */
export function notesToTex(notes: Note[]): string {
  if (notes.length === 1) {
    const note = notes[0];
    return markdownToTex(note.text, { title: note.title || undefined });
  }
  const body = notes
    .map((note) => `# ${note.title || t('tex.untitled')}\n\n${note.text}`)
    .join('\n\n---\n\n');
  // markdownToTex wraps a full document; strip its per-note heading duplication
  // by converting the combined body and then removing the title block.
  const combined = markdownToTex(body, { title: t('tex.collectionTitle') });
  return combined;
}

// ---------------------------------------------------------------------------
// BibTeX
// ---------------------------------------------------------------------------

/** One BibTeX entry: type, citation key, and normalized fields. */
export interface BibEntry {
  type: string;
  key: string;
  fields: Record<string, string>;
}

/** Parses BibTeX text into entries (brace/quote aware field values). */
export function parseBibtex(raw: string): BibEntry[] {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const entries: BibEntry[] = [];
  let i = 0;
  while (i < text.length) {
    const at = text.indexOf('@', i);
    if (at === -1) break;
    let j = at + 1;
    while (j < text.length && /[A-Za-z]/.test(text[j])) j += 1;
    const type = text
      .slice(at + 1, j)
      .toLowerCase()
      .trim();
    j = skipSpace(text, j);
    const open = text[j];
    if (!type || (open !== '{' && open !== '(')) {
      i = at + 1;
      continue;
    }
    const closeCh = open === '{' ? '}' : ')';
    // Find the matching close for the entry.
    let depth = 1;
    let k = j + 1;
    while (k < text.length && depth > 0) {
      if (text[k] === '\\') {
        k += 2;
        continue;
      }
      if (text[k] === open) depth += 1;
      else if (text[k] === closeCh) depth -= 1;
      k += 1;
    }
    if (depth !== 0) break;
    const inner = text.slice(j + 1, k - 1);
    i = k;
    if (type === 'comment' || type === 'preamble' || type === 'string') continue;
    const firstComma = inner.indexOf(',');
    const key = (firstComma === -1 ? inner : inner.slice(0, firstComma)).trim();
    if (!key) continue;
    const fields: Record<string, string> = {};
    let p = firstComma === -1 ? inner.length : firstComma + 1;
    while (p < inner.length) {
      p = skipSpace(inner, p);
      if (p >= inner.length) break;
      let name = '';
      while (p < inner.length && /[A-Za-z0-9_-]/.test(inner[p])) {
        name += inner[p];
        p += 1;
      }
      p = skipSpace(inner, p);
      if (inner[p] !== '=') {
        // Skip to the next comma at depth 0.
        let d = 1;
        while (p < inner.length && !(inner[p] === ',' && d === 1)) {
          if (inner[p] === '{') d += 1;
          else if (inner[p] === '}') d -= 1;
          p += 1;
        }
        p += 1;
        continue;
      }
      p += 1;
      p = skipSpace(inner, p);
      let value = '';
      if (inner[p] === '{') {
        const arg = extractBraced(inner, p);
        if (arg) {
          value = arg.content;
          p = arg.end;
        }
      } else if (inner[p] === '"') {
        const endQuote = inner.indexOf('"', p + 1);
        value = endQuote === -1 ? inner.slice(p + 1) : inner.slice(p + 1, endQuote);
        p = endQuote === -1 ? inner.length : endQuote + 1;
      } else {
        const start = p;
        while (p < inner.length && inner[p] !== ',') p += 1;
        value = inner.slice(start, p).trim();
      }
      if (name) fields[name.toLowerCase()] = value.replace(/\s+/g, ' ').trim();
      p = skipSpace(inner, p);
      if (inner[p] === ',') p += 1;
    }
    entries.push({ type, key, fields });
  }
  return entries;
}

function bibEscape(value: string): string {
  return value.replace(/\\/g, '').replace(/([{}%&#$])/g, '\\$1');
}

/** Converts BibTeX entries to portable import notes. */
export function bibToNotes(
  entries: BibEntry[],
): Array<{ title: string; text: string; labels: string[] }> {
  return entries.map((entry) => {
    const f = entry.fields;
    const lines: string[] = [];
    const citeParts: string[] = [];
    if (f.author) citeParts.push(f.author.replace(/\s+and\s+/gi, ', '));
    if (f.year) citeParts.push(`(${f.year})`);
    if (f.title) citeParts.push(f.title);
    const venue = f.journal || f.booktitle || f.publisher;
    if (venue) citeParts.push(venue);
    if (citeParts.length) lines.push(citeParts.join('. ').replace(/\.\./g, '.'));
    if (f.doi) lines.push(`DOI: https://doi.org/${f.doi.replace(/^https?:\/\/doi\.org\//, '')}`);
    if (f.url) lines.push(f.url);
    const abstract = f.abstract || f.annote || f.annotation;
    if (abstract) lines.push('', abstract);
    const labels = (f.keywords ?? f.tags ?? '')
      .split(/[;,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      title: f.title ? f.title.replace(/\s+/g, ' ').trim() : entry.key,
      text: lines.join('\n'),
      labels,
    };
  });
}

/**
 * Exports notes as BibTeX. Titles, DOIs/URLs and years are recovered
 * from the note text where present; the full text rides in `annote`.
 */
export function notesToBib(notes: Note[]): string {
  const blocks: string[] = [];
  for (const note of notes) {
    const doiMatch =
      /doi\.org\/(10\.\S+?)(?=[\s)\]]|$)/i.exec(note.text) ?? /DOI:?\s*(10\.\S+)/i.exec(note.text);
    const urlMatch = /https?:\/\/[^\s)\]]+/.exec(note.text);
    const yearMatch = /\b((?:19|20)\d{2})\b/.exec(note.text);
    const year = yearMatch
      ? yearMatch[1]
      : new Date(note.createdAt || Date.now()).getFullYear().toString();
    const slug =
      (note.title || 'reference')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 40) || 'reference';
    blocks.push(
      `@misc{${slug}-${note.id.slice(0, 8)},`,
      `  title = {${bibEscape(note.title || t('tex.untitled'))}},`,
      `  year = {${year}},`,
      ...(doiMatch ? [`  doi = {${bibEscape(doiMatch[1].replace(/[.,;]+$/, ''))}},`] : []),
      ...(urlMatch ? [`  url = {${bibEscape(urlMatch[0].replace(/[.,;]+$/, ''))}},`] : []),
      `  annote = {${bibEscape(note.text.replace(/\s+/g, ' ').trim())}}`,
      '}',
      '',
    );
  }
  return blocks.join('\n');
}

/** Mime type helper for .tex/.bib files (used by importers). */
export function texMime(name: string): string {
  return /\.bib$/i.test(name) ? 'application/x-bibtex' : mimeFromName(name);
}
