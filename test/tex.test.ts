import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { makeNote } from '../src/data';
import {
  bibToNotes,
  markdownToTex,
  notesToBib,
  notesToTex,
  parseBibtex,
  texToMarkdown,
} from '../src/tex';

const SAMPLE_TEX = String.raw`
\documentclass[11pt]{article}
\usepackage{amsmath}
\title{Quantum Notes}
\newcommand{\ket}[1]{|#1\rangle}
\begin{document}
\maketitle
\section{Introduction}
The state $\ket{\psi}$ evolves under \textbf{Hamiltonian} dynamics.\footnote{See the appendix.}
\begin{itemize}
\item First point for $\alpha + \beta$
\item Second \emph{point}
\end{itemize}
\newpage
\subsection{Results}
\begin{equation}
E = mc^2 \label{eq:energy}
\end{equation}
\[ \int_0^1 x^2 \, dx = \tfrac{1}{3} \]
\begin{tabular}{lcr}
Name & Score & Rank \\
Ada & 98 & 1 \\
Bob & 87 & 2 \\
\end{tabular}
As shown in \cite{einstein1905, newton1687} and \ref{eq:energy}.
\begin{verbatim}
code with \command and 100% coverage
\end{verbatim}
\end{document}
`;

describe('texToMarkdown', () => {
  test('converts a full article document', () => {
    const { title, markdown } = texToMarkdown(SAMPLE_TEX);
    assert.equal(title, 'Quantum Notes');
    // Headings carry Markdown levels.
    assert.match(markdown, /# Introduction/);
    assert.match(markdown, /## Results/);
    // User macro expanded inside inline math.
    assert.match(markdown, /\$\|\\psi\\rangle\$/);
    // Emphasis converted.
    assert.match(markdown, /\*\*Hamiltonian\*\*/);
    assert.match(markdown, /\*point\*/);
    // List items on separate lines, numbered/bulleted correctly.
    assert.match(markdown, /- First point/);
    assert.match(markdown, /- Second \*point\*/);
    // Display math preserved verbatim (label stripped, content kept).
    assert.match(markdown, /\$\$\s*E = mc\^2\s*\$\$/);
    assert.match(markdown, /\\int_0\^1 x\^2/);
    assert.match(markdown, /\$\$/);
    // Table converted with header row.
    assert.match(markdown, /\| Name \| Score \| Rank \|/);
    assert.match(markdown, /\| Ada \| 98 \| 1 \|/);
    // Footnote becomes a Markdown footnote definition.
    assert.match(markdown, /\[\^1\]: See the appendix\./);
    // Citations become Pandoc-style cites.
    assert.match(markdown, /\[@einstein1905\]; \[@newton1687\]/);
    // Verbatim code stays literal, percent comment marker untouched.
    assert.match(markdown, /code with \\command and 100% coverage/);
    // Page break becomes a rule.
    assert.match(markdown, /^---$/m);
  });

  test('inlines \\input files through the resolver', () => {
    const main = '\\begin{document}\nIntro.\n\\input{chap1}\n\\end{document}';
    const { markdown } = texToMarkdown(main, (path) =>
      path === 'chap1.tex' ? '\\section{Chapter One}\nBody text.' : undefined,
    );
    assert.match(markdown, /# Chapter One/);
    assert.match(markdown, /Body text\./);
  });

  test('numbered lists count sequentially', () => {
    const tex = '\\begin{enumerate}\n\\item Alpha\n\\item Beta\n\\end{enumerate}';
    const { markdown } = texToMarkdown(tex);
    assert.match(markdown, /1\. Alpha/);
    assert.match(markdown, /2\. Beta/);
  });

  test('description lists become bold-term bullets', () => {
    const tex = '\\begin{description}\n\\item[CPU] Central processing\n\\end{description}';
    const { markdown } = texToMarkdown(tex);
    assert.match(markdown, /- \*\*CPU\*\*: Central processing/);
  });
});

describe('markdownToTex', () => {
  test('emits a professional document with escaped text and preserved math', () => {
    const tex = markdownToTex(
      '# Heading One\n\nBody with 50% & $x^2$ math and **bold** plus a [link](https://example.com/a_b).\n\n- [ ] Task open\n- [x] Task done\n',
      { title: 'My Note' },
    );
    assert.match(tex, /\\documentclass\[11pt,a4paper\]\{article\}/);
    assert.match(tex, /\\usepackage\{booktabs\}/);
    assert.match(tex, /\\usepackage\[hidelinks\]\{hyperref\}/);
    assert.match(tex, /\\title\{My Note\}/);
    assert.match(tex, /\\maketitle/);
    assert.match(tex, /\\section\{Heading One\}/);
    assert.match(tex, /50\\% \\&/);
    assert.match(tex, /\$x\^2\$/);
    assert.match(tex, /\\textbf\{bold\}/);
    assert.match(tex, /\\href\{https:\/\/example\.com\/a_b\}\{link\}/);
    assert.match(tex, /\\item \$\$\square\$\$ Task open|\\item \$\\square\$ Task open/);
    assert.match(tex, /boxtimes/);
    assert.match(tex, /\\end\{document\}/);
  });

  test('tables become booktabs tabularx', () => {
    const tex = markdownToTex('| A | B |\n| :--- | ---: |\n| 1 | 2 |\n', {});
    assert.match(tex, /\\begin\{tabularx\}\{\\textwidth\}\{@\{\}l r@\{\}\}/);
    assert.match(tex, /\\toprule/);
    assert.match(tex, /\\midrule/);
    assert.match(tex, /\\bottomrule/);
  });

  test('code fences become listings', () => {
    const tex = markdownToTex('```js\nconst x = 1;\n```\n', {});
    assert.match(tex, /\\begin\{lstlisting\}/);
    assert.match(tex, /const x = 1;/);
  });

  test('round-trip tex -> markdown -> tex keeps key content', () => {
    const first = texToMarkdown(SAMPLE_TEX);
    const back = markdownToTex(first.markdown, { title: first.title });
    assert.match(back, /\\section\{Introduction\}/);
    assert.match(back, /\\footnote\{See the appendix\.\}/);
    assert.match(back, /Hamiltonian/);
    assert.match(back, /\\begin\{itemize\}/);
  });
});

describe('bibtex', () => {
  const BIB = `
@article{einstein1905,
  author = {Einstein, Albert},
  title = {On the Electrodynamics of Moving Bodies},
  journal = {Annalen der Physik},
  year = {1905},
  volume = {322},
  pages = {891--921},
  doi = {10.1002/andp.19053221004}
}

@book{knuth1984,
  author = "Knuth, Donald E.",
  title = "The TeXbook",
  publisher = {Addison-Wesley},
  year = 1984,
  keywords = {typesetting, tex}
}
`;

  test('parses entries with braced, quoted and bare values', () => {
    const entries = parseBibtex(BIB);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].type, 'article');
    assert.equal(entries[0].key, 'einstein1905');
    assert.equal(entries[0].fields.title, 'On the Electrodynamics of Moving Bodies');
    assert.equal(entries[0].fields.year, '1905');
    assert.equal(entries[1].fields.author, 'Knuth, Donald E.');
    assert.equal(entries[1].fields.year, '1984');
  });

  test('converts entries to notes with labels from keywords', () => {
    const notes = bibToNotes(parseBibtex(BIB));
    assert.equal(notes[0].title, 'On the Electrodynamics of Moving Bodies');
    assert.match(notes[0].text, /Einstein, Albert/);
    assert.match(notes[0].text, /doi\.org\/10\.1002\/andp\.19053221004/);
    assert.deepEqual(notes[1].labels, ['typesetting', 'tex']);
  });

  test('notes export to bibtex and parse back', () => {
    const note = makeNote(1, 'mint');
    note.title = 'Deep Learning';
    note.text = 'Hinton et al. (2012) https://doi.org/10.1000/xyz123 — a survey.';
    const bib = notesToBib([note]);
    assert.match(bib, /@misc\{deep-learning-[0-9a-f]{8},/);
    assert.match(bib, /title = \{Deep Learning\}/);
    assert.match(bib, /year = \{2012\}/);
    assert.match(bib, /doi = \{10\.1000\/xyz123\}/);
    const parsed = parseBibtex(bib);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].fields.title, 'Deep Learning');
  });
});

describe('notesToTex', () => {
  test('single note becomes titled document; many notes become sections', () => {
    const a = makeNote(1, 'mint');
    a.title = 'Alpha';
    a.text = 'First body.';
    const single = notesToTex([a]);
    assert.match(single, /\\title\{Alpha\}/);
    assert.match(single, /First body\./);
    const b = makeNote(2, 'mint');
    b.title = 'Beta';
    b.text = 'Second body.';
    const both = notesToTex([a, b]);
    assert.match(both, /\\section\{Alpha\}/);
    assert.match(both, /\\section\{Beta\}/);
    assert.match(both, /\\bigskip\\hrule\\bigskip/);
  });
});
