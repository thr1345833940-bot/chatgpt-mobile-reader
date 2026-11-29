import { english } from './en.ts';
import { japanese } from './ja.ts';
import { simplified } from './zh-CN.ts';
import { traditional } from './zh-TW.ts';

export type MessageKey = keyof typeof simplified;
export type Catalog = Record<MessageKey, string>;
export type Values = Record<string, string | number>;
export type Translate = (key: MessageKey, values?: Values) => string;

export const catalogs = { 'zh-CN': simplified, 'zh-TW': traditional, en: english, ja: japanese };
export type Locale = keyof typeof catalogs;
export type LanguagePreference = Locale | 'auto';

export const languageNames: Record<Locale, string> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
};

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && Object.hasOwn(catalogs, value);
}

export function resolveLocale(preference: LanguagePreference, languages: readonly string[]): Locale {
  if (preference !== 'auto') return preference;
  for (const tag of languages) {
    const parts = tag.toLowerCase().split('-');
    switch (parts[0]) {
      case 'en': return 'en';
      case 'ja': return 'ja';
      case 'zh': {
        if (parts.includes('hans')) return 'zh-CN';
        if (parts.includes('hant') || ['tw', 'hk', 'mo'].some(region => parts.includes(region))) return 'zh-TW';
        return 'zh-CN';
      }
    }
  }
  return 'en';
}

export function translator(locale: Locale): Translate {
  const messages = catalogs[locale];
  return (key, values) => {
    const message = messages[key];
    return values ? message.replace(/\{(\w+)\}/g, (placeholder, name: string) => String(values[name] ?? placeholder)) : message;
  };
}
