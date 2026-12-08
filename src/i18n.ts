/**
 * @fileoverview Internationalization runtime: locale resolution (user
 * choice, Obsidian app language, then system languages), translation
 * lookup with English fallback and plural categories, and Intl-based
 * number/date formatting. Every user-visible string in the plugin is
 * sourced from the locale dictionaries in src/locales/ — no string is
 * hardcoded at its call site.
 */

import ar from './locales/ar.json';
import de from './locales/de.json';
import en from './locales/en.json';
import es from './locales/es.json';
import fr from './locales/fr.json';
import hi from './locales/hi.json';
import ja from './locales/ja.json';
import ptBR from './locales/pt-BR.json';
import zhCN from './locales/zh-CN.json';

/** Locale codes shipped with the plugin. English is the complete source. */
export const SUPPORTED_LOCALES = [
  'en',
  'es',
  'fr',
  'de',
  'hi',
  'ja',
  'zh-CN',
  'pt-BR',
  'ar',
] as const;

/** A shipped locale code. */
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** Native display names for the language picker (endonyms; no translation applied). */
export const LOCALE_NAMES: Record<SupportedLocale, string> = {
  en: 'English',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  hi: 'हिन्दी',
  ja: '日本語',
  'zh-CN': '简体中文',
  'pt-BR': 'Português (Brasil)',
  ar: 'العربية',
};

type LocaleDict = Record<string, string>;

const LOCALES: Record<SupportedLocale, LocaleDict> = {
  en: en,
  es: es,
  fr: fr,
  de: de,
  hi: hi,
  ja: ja,
  'zh-CN': zhCN,
  'pt-BR': ptBR,
  ar: ar,
};

let current: SupportedLocale = 'en';

/** The locale currently used for translations and formatting. */
export function getLocale(): SupportedLocale {
  return current;
}

/** Normalizes any locale form (en_US, zh-Hans, pt) to a shipped locale, or null. */
export function normalizeLocale(input: string | undefined | null): SupportedLocale | null {
  if (!input) return null;
  const cleaned = input.trim().replace(/_/g, '-');
  if (!cleaned) return null;
  const exact = SUPPORTED_LOCALES.find(
    (code) => code.toLocaleLowerCase() === cleaned.toLocaleLowerCase(),
  );
  if (exact) return exact;
  const base = cleaned.split('-')[0]?.toLocaleLowerCase();
  if (base === 'zh') return 'zh-CN';
  if (base === 'pt') return 'pt-BR';
  return SUPPORTED_LOCALES.find((code) => code.split('-')[0]?.toLocaleLowerCase() === base) ?? null;
}

/**
 * Resolves the effective locale: explicit user choice first, then the
 * Obsidian app language, then the system language list, then English.
 * The setting value 'auto' (and anything unrecognized) uses the chain.
 */
export function resolveLocale(
  setting: string | undefined,
  systemLanguages: readonly string[],
  appLocale?: string,
): SupportedLocale {
  if (setting && setting !== 'auto') {
    const chosen = normalizeLocale(setting);
    if (chosen) return chosen;
  }
  const fromApp = normalizeLocale(appLocale);
  if (fromApp) return fromApp;
  for (const language of systemLanguages) {
    const matched = normalizeLocale(language);
    if (matched) return matched;
  }
  return 'en';
}

/** Reads Obsidian's app language via the global moment locale, when present. */
function appLocale(): string | undefined {
  try {
    const momentGlobal =
      typeof window !== 'undefined'
        ? (window as unknown as { moment?: { locale?: () => string } }).moment
        : undefined;
    return momentGlobal?.locale?.();
  } catch {
    return undefined;
  }
}

/** Reads the OS/system language list from navigator, across WebViews. */
function systemLanguages(): string[] {
  try {
    const nav: Navigator | undefined = typeof window !== 'undefined' ? window.navigator : undefined;
    if (!nav) return [];
    const languages: unknown = nav.languages;
    if (Array.isArray(languages) && languages.length) {
      return languages.filter((language): language is string => typeof language === 'string');
    }
    return nav.language ? [nav.language] : [];
  } catch {
    return [];
  }
}

/** Activates the locale resolved from the setting, app language, and system languages. */
export function initLocale(setting: string | undefined): SupportedLocale {
  current = resolveLocale(setting, systemLanguages(), appLocale());
  return current;
}

/** Switches the active locale (resolved through the same normalization). */
export function setLocale(locale: string): SupportedLocale {
  current = normalizeLocale(locale) ?? 'en';
  return current;
}

/**
 * Translates a key. Lookup order: current locale plural variant (when a
 * numeric `count` param is given), current locale, English plural
 * variant, English, then the key itself. `{name}` placeholders are
 * filled from params; unknown placeholders are left intact.
 */
export function t(key: string, params?: Record<string, string | number>): string {
  let template: string | undefined;
  const count = params?.count;
  if (typeof count === 'number') {
    const category = new Intl.PluralRules(current).select(count);
    template =
      LOCALES[current][`${key}.${category}`] ??
      LOCALES[current][`${key}.other`] ??
      LOCALES.en[`${key}.${category}`] ??
      LOCALES.en[`${key}.other`];
  }
  template ??= LOCALES[current][key] ?? LOCALES.en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
    if (!params || !(name in params)) return whole;
    const value = params[name];
    return typeof value === 'number' ? formatNumber(value) : String(value);
  });
}

/** Formats a number in the active locale. */
export function formatNumber(value: number): string {
  return new Intl.NumberFormat(current).format(value);
}

/** Formats a date in the active locale with the given Intl options. */
export function formatDate(date: Date, options?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(current, options).format(date);
}

/** Formats a relative duration through Intl.RelativeTimeFormat. */
export function formatRelative(value: number, unit: IntlRelativeTimeFormatUnit): string {
  return new Intl.RelativeTimeFormat(current, { numeric: 'auto', style: 'narrow' }).format(
    value,
    unit,
  );
}

type IntlRelativeTimeFormatUnit = 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'year';
