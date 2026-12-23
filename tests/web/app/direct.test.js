// Unit tests for web/app/js/direct.js: domains, search and the choice behind the sheet
// "Белый список". Run: node --test "tests/web/**/*.test.js"
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { domainToASCII, domainToUnicode } = require('node:url');
const { parseSite, showSite, fold, createChoice, MAX_OWN } = require('../../../web/app/js/direct.js');

const LIST = {
  groups: [
    { id: 'banks', services: [{ name: 'Первый банк', domains: ['bank.example', 'банк.рф'] }] },
    { id: 'markets', services: [{ name: 'Всё сразу', domains: ['shop.example'] }] },
    { id: 'max', services: [] }
  ],
  apps: [
    { id: 'bank', label: 'Банк', group: 'banks', selected: true },
    { id: 'refused', label: 'Другой банк', group: 'banks', selected: false },
    { id: 'shop', label: 'Магазин', group: 'markets', selected: false },
    { id: 'taxi', label: 'Такси', group: 'services', selected: true },
    { id: 'notes', label: 'Заметки', group: null, selected: false }
  ]
};
const DIRECT = { enabled: true, groups: { banks: true, markets: false, max: true }, own: ['example.ru'] };
const open = (direct) => createChoice(LIST, { ...DIRECT, ...direct });
const app = (id) => LIST.apps.find((item) => item.id === id);
const chosen = (choice) => LIST.apps.filter(choice.app).map((item) => item.id);

test('parseSite: an address, a link or a sentence with a link in it', () => {
  const cases = {
    'example.ru': 'example.ru',
    '  WWW.Example.RU. ': 'example.ru',
    'https://www.example.ru/item/5?from=app#buy': 'example.ru',
    'http://shop.example.ru:8443/': 'shop.example.ru',
    'example.ru/catalog': 'example.ru',
    'Смотри, что нашёл: https://example.ru/item/5 скидка': 'example.ru',
    'пример.рф': 'xn--e1afmkfd.xn--p1ai',
    'https://Пример.РФ/новости': 'xn--e1afmkfd.xn--p1ai',
    'xn--e1afmkfd.xn--p1ai': 'xn--e1afmkfd.xn--p1ai'
  };
  for (const [input, domain] of Object.entries(cases)) assert.equal(parseSite(input), domain, input);
});

test('parseSite: says in Russian what is wrong', () => {
  const cases = {
    '': /^Введите/, '   ': /^Введите/, 'мой сайт': /пробелов/, 'sber': /целиком/, 'https://localhost/': /целиком/,
    '203.0.113.7': /не цифры/, 'http://[::1]/': /не цифры/, '0x7f.1': /не цифры/, 'ivan@example.ru': /Не похоже/, '.ru': /Не похоже/,
    'exa_mple.ru': /Не похоже/, 'https://': /целиком|Не похоже/, 'javascript:alert(1)': /Не похоже/, ['a'.repeat(64) + '.ru']: /Не похоже/
  };
  for (const [input, message] of Object.entries(cases)) assert.throws(() => parseSite(input), { message }, JSON.stringify(input));
});

test('showSite: gives a domain its letters back', () => {
  for (const name of ['пример.рф', 'банк-развитие.москва', 'яндекс.рф', 'münchen.de', 'пример1.example.ru', 'example.ru', '例え.jp']) {
    assert.equal(showSite(domainToASCII(name)), name);
  }
  assert.equal(showSite('пример.рф'), 'пример.рф');
  // What is no punycode stays as it is
  for (const broken of ['xn--.ru', 'xn--a.ru', 'xn--0.ru', 'xn--ыы.ru', 'xn--99999999999999.ru']) {
    assert.equal(typeof showSite(broken), 'string', broken);
    assert.ok(domainToUnicode(broken) !== showSite(broken) || showSite(broken) === broken, broken);
  }
});

test('fold: Russian and Latin spellings of one name meet, spaces and quotes do not count', () => {
  for (const [typed, name] of [['озон', 'Ozon'], ['макс', 'MAX'], ['сбер банк', 'СберБанк'], ['мвидео', 'mvideo.ru'], ['летуаль', 'Л’Этуаль'], ['ёлка', 'Елка'], ['т-банк', 'Т-Банк'], ['sber', 'СберБанк']]) {
    assert.ok(fold(name).includes(fold(typed)), typed + ' in ' + name);
  }
  assert.equal(fold(' - '), '');
});

test('createChoice: untouched, it sends back only the apps that differ from their set', () => {
  const choice = open();
  assert.equal(choice.changed, false);
  assert.deepEqual(chosen(choice), ['bank', 'taxi']);
  assert.deepEqual(choice.toSend(), { enabled: true, groups: DIRECT.groups, apps: { refused: false, taxi: true }, own: ['example.ru'] });
});

test('createChoice: a set takes its apps along, except those the user has decided about', () => {
  const choice = open();
  choice.setGroup('markets', true);
  assert.deepEqual(chosen(choice), ['bank', 'shop', 'taxi']);
  assert.equal(choice.changed, true);
  choice.setGroup('banks', false);
  assert.deepEqual(chosen(choice), ['shop', 'taxi']);
  assert.deepEqual(choice.toSend().apps, { taxi: true });
  choice.setGroup('banks', true);
  assert.deepEqual(chosen(choice), ['bank', 'shop', 'taxi']);
  choice.setApp(app('refused'), true);         // the same as its set again: nothing to remember
  choice.setApp(app('taxi'), false);
  assert.deepEqual(choice.toSend().apps, {});
  assert.deepEqual(DIRECT.groups, { banks: true, markets: false, max: true });
});

test('createChoice: whatever is let past turns the list on, taking away does not', () => {
  for (const act of [(c) => c.setGroup('markets', true), (c) => c.setApp(app('notes'), true), (c) => c.addSite('new.example')]) {
    const choice = open({ enabled: false });
    act(choice);
    assert.equal(choice.enabled, true);
  }
  for (const act of [(c) => c.setGroup('banks', false), (c) => c.setApp(app('bank'), false), (c) => c.removeSite('example.ru')]) {
    const choice = open({ enabled: false });
    act(choice);
    assert.deepEqual([choice.enabled, choice.changed], [false, true]);
  }
});

test('createChoice: own sites, each once and not when a set that is on has it', () => {
  const choice = open();
  assert.equal(choice.addSite('https://www.пример.рф/новости'), 'xn--e1afmkfd.xn--p1ai');
  assert.deepEqual(choice.toSend().own, ['example.ru', 'xn--e1afmkfd.xn--p1ai']);
  assert.throws(() => choice.addSite('пример.рф'), /уже добавлен/);
  assert.throws(() => choice.addSite('https://www.bank.example/'), /«Первый банк»/);
  assert.throws(() => choice.addSite('банк.рф'), /«Первый банк»/);
  assert.throws(() => choice.addSite('нет'), /целиком/);
  choice.addSite('online.bank.example');       // may answer from another place than its site
  choice.addSite('shop.example');              // its set is off
  choice.removeSite('example.ru');
  assert.deepEqual(choice.toSend().own, ['xn--e1afmkfd.xn--p1ai', 'online.bank.example', 'shop.example']);

  const full = open({ own: Array.from({ length: MAX_OWN }, (_, i) => `site${i}.example`) });
  assert.throws(() => full.addSite('one.more.example'), new RegExp(String(MAX_OWN)));
  assert.equal(full.changed, false);
});
