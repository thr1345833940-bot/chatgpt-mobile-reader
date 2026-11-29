import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogs, isLocale, resolveLocale, translator, type MessageKey } from '../src/i18n/index.ts';

test('resolves Chinese script and region variants and honors browser preference order', () => {
  assert.equal(resolveLocale('auto', ['zh-MO']), 'zh-TW');
  assert.equal(resolveLocale('auto', ['zh-Hans-HK']), 'zh-CN');
  assert.equal(resolveLocale('auto', ['de-DE', 'zh-Hant']), 'zh-TW');
  assert.equal(resolveLocale('auto', ['ja-JP', 'en-GB']), 'ja');
  assert.equal(resolveLocale('auto', ['fr-FR']), 'en');
  assert.equal(resolveLocale('zh-CN', ['en-GB']), 'zh-CN');
  assert.equal(isLocale('constructor'), false);
});

test('translated catalogs cover the same message keys and substitutions', () => {
  const reference = catalogs['zh-CN'];
  const keys = Object.keys(reference) as MessageKey[];
  const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort();
  for (const [locale, catalog] of Object.entries(catalogs)) {
    assert.deepEqual(Object.keys(catalog).sort(), [...keys].sort(), locale);
    for (const key of keys) {
      assert.ok(catalog[key].trim().length);
      assert.deepEqual(placeholders(catalog[key]), placeholders(reference[key]), locale + '/' + key);
    }
  }
  assert.equal(translator('en')('selectItem', { title: 'A {title} $&' }), 'Select A {title} $&');
});
