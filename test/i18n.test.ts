import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, test } from 'node:test';

import en from '../src/locales/en.json';
import {
  SUPPORTED_LOCALES,
  formatNumber,
  getLocale,
  normalizeLocale,
  resolveLocale,
  setLocale,
  t,
} from '../src/i18n';
import ar from '../src/locales/ar.json';
import de from '../src/locales/de.json';
import es from '../src/locales/es.json';
import fr from '../src/locales/fr.json';
import hi from '../src/locales/hi.json';
import ja from '../src/locales/ja.json';
import ptBR from '../src/locales/pt-BR.json';
import zhCN from '../src/locales/zh-CN.json';

const enDict = en as Record<string, string>;
const shipped: Record<string, Record<string, string>> = {
  es: es as Record<string, string>,
  fr: fr as Record<string, string>,
  de: de as Record<string, string>,
  hi: hi as Record<string, string>,
  ja: ja as Record<string, string>,
  'zh-CN': zhCN as Record<string, string>,
  'pt-BR': ptBR as Record<string, string>,
  ar: ar as Record<string, string>,
};

describe('locale resolution', () => {
  test('explicit user choice wins over app and system', () => {
    assert.equal(resolveLocale('de', ['en-US'], 'fr'), 'de');
  });

  test('auto uses the app language, then system languages', () => {
    assert.equal(resolveLocale('auto', ['en-US'], 'es'), 'es');
    assert.equal(resolveLocale('auto', ['fr-CA', 'en-US'], undefined), 'fr');
    assert.equal(resolveLocale(undefined, ['hi-IN']), 'hi');
  });

  test('normalizes regional and script variants', () => {
    assert.equal(normalizeLocale('pt-PT'), 'pt-BR');
    assert.equal(normalizeLocale('zh-Hant-TW'), 'zh-CN');
    assert.equal(normalizeLocale('EN_us'), 'en');
    assert.equal(normalizeLocale('xx-YY'), null);
    assert.equal(normalizeLocale(undefined), null);
  });

  test('falls back to English when nothing matches', () => {
    assert.equal(resolveLocale('auto', ['xx'], 'yy'), 'en');
    assert.equal(resolveLocale('klingon', []), 'en');
  });
});

describe('translation lookup', () => {
  test('resolves current locale, then English fallback, then the key', () => {
    setLocale('es');
    assert.equal(getLocale(), 'es');
    assert.equal(t('sidebar.notes'), 'Notas');
    // Long-tail keys not yet translated fall back to English text.
    assert.equal(t('takeout.title'), enDict['takeout.title']);
    assert.equal(t('no.such.key.anywhere'), 'no.such.key.anywhere');
    setLocale('en');
    assert.equal(t('sidebar.notes'), 'Notes');
  });

  test('pluralizes through Intl categories and formats the count', () => {
    setLocale('en');
    assert.equal(t('sidebar.notesOnBoard', { count: 1 }), '1 note on the board');
    assert.equal(t('sidebar.notesOnBoard', { count: 5 }), '5 notes on the board');
    assert.equal(formatNumber(1234), '1,234');
  });

  test('interpolates params and leaves unknown placeholders intact', () => {
    setLocale('en');
    assert.equal(t('card.filterByLabel', { label: 'Bank' }), 'Filter by Bank');
    assert.equal(t('card.filterByLabel', {}), 'Filter by {label}');
  });
});

describe('dictionary integrity', () => {
  test('every shipped locale only adds keys that exist in English', () => {
    for (const [code, dict] of Object.entries(shipped)) {
      for (const key of Object.keys(dict)) {
        assert.ok(key in enDict, `${code} has unknown key ${key}`);
      }
      assert.ok(Object.keys(dict).length >= 100, `${code} core coverage too small`);
    }
  });

  test('every literal t() key in src exists in the English dictionary', () => {
    const files = readdirSync('src').filter((file) => file.endsWith('.ts'));
    const missing: string[] = [];
    for (const file of files) {
      const text = readFileSync(`src/${file}`, 'utf-8');
      for (const match of text.matchAll(/\bt\('([^']+)'/g)) {
        const key = match[1];
        const pluralOne = `${key}.one`;
        const pluralOther = `${key}.other`;
        if (!(key in enDict) && !(pluralOne in enDict) && !(pluralOther in enDict)) {
          missing.push(`${file}: ${key}`);
        }
      }
      // Template-prefix keys (t(`prefix.${x}`)) need at least one member.
      for (const match of text.matchAll(/\bt\(`([^`$]+)\$\{/g)) {
        const prefix = match[1];
        if (!Object.keys(enDict).some((key) => key.startsWith(prefix))) {
          missing.push(`${file}: prefix ${prefix}`);
        }
      }
    }
    assert.deepEqual(missing, []);
  });

  test('supported locales match the shipped dictionaries', () => {
    assert.deepEqual(
      [...SUPPORTED_LOCALES].sort(),
      ['ar', 'de', 'en', 'es', 'fr', 'hi', 'ja', 'pt-BR', 'zh-CN'].sort(),
    );
  });
});
