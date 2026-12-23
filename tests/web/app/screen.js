// The real app screen in Node, for tests: web/app/index.html with its own scripts, on a small
// stand-in for the document of a browser, with a clock of its own and a phone that records
// what it is asked for. There is no layout and no style here. What can be asked is what is
// written, what is hidden and what a tap does.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const APP = path.join(__dirname, '../../../web/app');
// These only draw, and the page works without them
const PICTURES = /(backdrop|drone|banner|scene)\.js$/;
const VOID = /^(meta|link|input|img|br)$/;

/* ---- The document ------------------------------------------------------------------ */

class Node {
  constructor() {
    this.parentNode = null;
    this.childNodes = [];
    this.listeners = {};
  }

  get firstChild() { return this.childNodes[0] || null; }
  get children() { return this.childNodes.filter((node) => node instanceof Element); }
  get firstElementChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }

  insertBefore(node, before) {
    if (node.parentNode) node.parentNode.removeChild(node);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }

  appendChild(node) { return this.insertBefore(node, null); }

  removeChild(node) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    return node;
  }

  contains(node) {
    while (node && node !== this) node = node.parentNode;
    return node === this;
  }

  all() { return this.children.flatMap((node) => [node, ...node.all()]); }
  querySelectorAll(selector) { return this.all().filter((node) => node.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  addEventListener(type, listener) { (this.listeners[type] = this.listeners[type] || []).push(listener); }
  removeEventListener(type, listener) { this.listeners[type] = (this.listeners[type] || []).filter((other) => other !== listener); }

  dispatch(type, more) {
    const event = Object.assign({ type, target: this, preventDefault() {}, stopPropagation() {} }, more);
    for (let node = this; node; node = node.parentNode) {
      (node.listeners[type] || []).slice().forEach((listener) => listener.call(node, event));
    }
  }
}

class Text extends Node {
  constructor(text) {
    super();
    this.textContent = text;
  }
}

class Element extends Node {
  constructor(tag, document) {
    super();
    Object.assign(this, { tagName: tag.toUpperCase(), ownerDocument: document, attributes: {}, value: '', checked: false, disabled: false, tabIndex: 0, scrollTop: 0, scrollLeft: 0 });
    this.style = { setProperty() {}, removeProperty() {} };
    for (const size of ['offsetWidth', 'offsetHeight', 'offsetLeft', 'offsetTop', 'clientWidth', 'clientHeight', 'scrollWidth', 'scrollHeight']) this[size] = 0;
    const names = () => (this.className ? this.className.split(/\s+/) : []);
    this.classList = {
      contains: (name) => names().includes(name),
      toggle: (name, on = !names().includes(name)) => {
        this.className = names().filter((other) => other !== name).concat(on ? name : []).join(' ');
        return on;
      },
      add: (...added) => added.forEach((name) => this.classList.toggle(name, true)),
      remove: (...removed) => removed.forEach((name) => this.classList.toggle(name, false))
    };
  }

  getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  hasAttribute(name) { return name in this.attributes; }

  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(on) { if (on) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
  get textContent() { return this.childNodes.map((node) => node.textContent).join(''); }
  set textContent(text) {
    this.childNodes.slice().forEach((node) => this.removeChild(node));
    if (text !== '') this.appendChild(new Text(String(text)));
  }

  set innerHTML(html) {
    this.textContent = '';
    parse(html, this, this.ownerDocument);
  }

  get offsetParent() {
    let node = this;
    while (node instanceof Element && !node.hidden) node = node.parentNode;
    return node instanceof Element ? null : this.parentNode;
  }

  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  focus() { this.ownerDocument.activeElement = this; }

  // Lists of tag, #id, .class, [name] and [name="value"], in one place each
  matches(selector) {
    return selector.split(',').some((part) => {
      const pieces = part.trim().match(/^[a-z][a-z\d]*|#[\w-]+|\.[\w-]+|\[[\w-]+(?:="[^"]*")?\]/gi) || [];
      if (pieces.join('') !== part.trim()) throw new Error('screen.js does not know the selector ' + selector);
      return pieces.every((piece) => {
        const attribute = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(piece);
        if (attribute) return attribute[2] === undefined ? this.hasAttribute(attribute[1]) : this.getAttribute(attribute[1]) === attribute[2];
        return piece[0] === '#' ? this.id === piece.slice(1) : piece[0] === '.' ? this.classList.contains(piece.slice(1)) : this.tagName === piece.toUpperCase();
      });
    });
  }

  closest(selector) {
    let node = this;
    while (node instanceof Element && !node.matches(selector)) node = node.parentNode;
    return node instanceof Element ? node : null;
  }
}

function parse(html, root, document) {
  let open = root;
  for (const [, comment, close, tag, attributes, text] of html.matchAll(/<!(--[^]*?--|[^>]*)>|<\/([\w-]+)>|<([\w-]+)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g)) {
    if (comment !== undefined) continue;
    if (close) {
      if (!VOID.test(close)) open = open.parentNode;
    } else if (tag) {
      const node = new Element(tag, document);
      for (const [, name, value] of attributes.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) node.setAttribute(name, value || '');
      node.checked = node.hasAttribute('checked');
      open.appendChild(node);
      if (!VOID.test(tag)) open = node;
    } else {
      open.appendChild(new Text(text.replace(/&nbsp;/g, '\u00a0')));
    }
  }
}

/* ---- The clock ----------------------------------------------------------------------- */

function createClock() {
  const timers = new Map();
  let last = 0;
  const add = (every) => (fn, ms) => {
    timers.set(++last, { fn, at: clock.steady + Math.max(1, ms || 0), every: every ? Math.max(1, ms) : 0 });
    return last;
  };
  const clock = {
    steady: 0,                   // never set by anybody, like performance.now()
    set: 1.8e12,                 // what the clock of the phone showed at the beginning
    now: () => clock.set + clock.steady,
    setTimeout: add(false),
    setInterval: add(true),
    clear: (id) => { timers.delete(id); },
    async wait(ms) {
      const until = clock.steady + ms;
      for (;;) {
        await new Promise(setImmediate);         // promises of the page
        const due = [...timers].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        const [id, timer] = due;
        clock.steady = timer.at;
        if (timer.every) timer.at += timer.every; else timers.delete(id);
        timer.fn();
      }
      clock.steady = until;
    }
  };
  return clock;
}

/* ---- The screen ------------------------------------------------------------------------ */

const SERVERS = [['a', 'Stockholm', 34], ['b', 'Frankfurt', 41]].map(([name, location, latencyMs]) => (
  { url: 'https://' + name + '.example.com', name, location, latencyMs, latencyAt: 1.8e12, status: 'available' }));

// first: the state of the phone when the app is opened
async function openScreen(first) {
  const clock = createClock();
  const document = new Node();
  const found = {};              // by id: nodes with one are never taken away
  const html = fs.readFileSync(path.join(APP, 'index.html'), 'utf8');
  Object.assign(document, {
    hidden: false,
    createElement: (tag) => new Element(tag, document),
    createElementNS: (space, tag) => new Element(tag, document),
    createTextNode: (text) => new Text(text),
    getElementById: (id) => found[id] || (found[id] = document.all().find((node) => node.id === id) || null)
  });
  parse(html, document, document);
  document.body = document.querySelector('body');
  document.activeElement = document.body;

  const complete = (state) => Object.assign({ server: SERVERS[0], servers: SERVERS, networkType: 'cellular', tunnelUp: false, features: ['pause'], platform: 'android' }, state);
  const screen = { clock, document, state: complete(first), calls: [], felt: [], answer: null };
  // answer(name): what the phone does when it is asked for something
  const phone = { getState: () => JSON.stringify(screen.state), haptic: (kind) => { screen.felt.push(kind); } };
  for (const name of ['connect', 'disconnect', 'selectServer', 'setServer', 'setAutoConnect', 'testServers', 'pause']) {
    phone[name] = () => {
      screen.calls.push(name);
      if (screen.answer) screen.answer(name);
    };
  }

  const window = {
    document, StrekozaAndroid: phone, URL, innerWidth: 390, innerHeight: 844,
    location: { protocol: 'https:', origin: 'https://app.example.com', search: '' },
    navigator: { userAgent: '' }, console: { warn() {}, error: console.error },
    // A phone whose owner wants no movement: every word is there at once
    matchMedia: (query) => ({ matches: /reduce|coarse/.test(query), addEventListener() {} }),
    performance: { now: () => clock.steady },
    setTimeout: clock.setTimeout, setInterval: clock.setInterval, clearTimeout: clock.clear, clearInterval: clock.clear,
    requestAnimationFrame: (fn) => clock.setTimeout(() => fn(clock.steady), 16), cancelAnimationFrame: clock.clear,
    addEventListener() {}, removeEventListener() {}
  };
  window.window = window;
  vm.createContext(window);
  vm.runInContext('(function (now) { Date = class extends Date { constructor(...from) { super(...(from.length ? from : [now()])); } static now() { return now(); } }; })', window)(clock.now);
  for (const script of document.querySelectorAll('script')) {
    const file = path.join(APP, script.getAttribute('src'));
    document.currentScript = script;
    if (!PICTURES.test(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), window, { filename: file });
  }
  await clock.wait(0);

  const byId = (id) => document.getElementById(id);
  return Object.assign(screen, {
    // The phone tells the page about a new state
    push(state) {
      screen.state = complete(state);
      window.__strekozaOnState(JSON.stringify(screen.state));
    },
    wait: clock.wait,
    isShown: (id) => byId(id).offsetParent !== null,
    text: (id) => byId(id).textContent,
    headline: () => ['headline-a', 'headline-b'].map((id) => byId(id).getAttribute('data-text')).join(' '),
    // A tap; a finger finds only what is shown. Returns what the phone was asked for
    async tap(id) {
      if (!screen.isShown(id)) throw new Error('There is nothing to tap: ' + id);
      const before = screen.calls.length;
      byId(id).dispatch('click');
      await clock.wait(0);
      return screen.calls.slice(before);
    },
    // The big button as it is drawn
    button: () => ({
      word: screen.text('power-label'),
      picture: byId('power-glyph').getAttribute('href'),
      on: byId('power-btn').getAttribute('aria-checked') === 'true'
    })
  });
}

module.exports = { openScreen };
