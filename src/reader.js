'use strict';
/* One Page — an EPUB reader laid out like a printed book.
 *
 * The whole book is rendered as one CSS multi-column flow. Each column is
 * exactly one page; the visible window (#text) shows one or two columns and
 * turning a page slides the flow sideways by whole columns.
 */

const XLINK = 'http://www.w3.org/1999/xlink';
const $ = (selector, root = document) => root.querySelector(selector);
const tauri = window.__TAURI__;
const appWindow = tauri.window.getCurrentWindow();

const TYPEFACES = {
  garamond: { name: 'EB Garamond', stack: '"EB Garamond", Georgia, serif', size: 1 },
  literata: { name: 'Literata', stack: 'Literata, Georgia, serif', size: 0.86 },
  crimson: { name: 'Crimson Pro', stack: '"Crimson Pro", Georgia, serif', size: 1.02 },
  baskerville: { name: 'Libre Baskerville', stack: '"Libre Baskerville", Georgia, serif', size: 0.82 },
};
const DEFAULT_TYPE = { face: 'garamond', scale: 1, spacing: 1.5 };
const TYPE_LIMITS = { scale: [0.7, 1.8], spacing: [1.2, 2] };

/* Persistent data, stored as JSON in the OS config folder (see main.rs).
   library.books is keyed by the book's identifier and holds: path, title,
   author, firstOpened, lastOpened, position, page, total, progress, typography,
   bookmarks. */
const config = {
  settings: { twoPages: true, lastBook: null, hintShown: false, watch: false },
  library: { books: {} },
};

async function loadConfig(name) {
  try {
    const text = await tauri.core.invoke('read_config', { name });
    if (text) Object.assign(config[name], JSON.parse(text));
  } catch (err) {
    console.error(`could not read ${name}`, err);
  }
}

/* Saves right away (so nothing is lost when the window closes) but never runs
   two writes of the same file at once; rapid changes collapse into one write. */
const saving = {};
function persist(name) {
  const job = (saving[name] ??= { busy: false, dirty: false });
  job.dirty = true;
  if (job.busy) return;
  job.busy = true;
  (async () => {
    while (job.dirty) {
      job.dirty = false;
      try {
        await tauri.core.invoke('write_config', { name, contents: JSON.stringify(config[name], null, 2) });
      } catch (err) {
        console.error(`could not save ${name}`, err);
      }
    }
    job.busy = false;
  })();
}

const ui = {
  welcome: $('#welcome'), book: $('#book'), text: $('#text'),
  verso: $('.page.verso'), recto: $('.page.recto'),
  bar: $('#bar'), title: $('#title'), where: $('#where'),
  viewButton: $('#view-button'), typeButton: $('#type-button'), fullscreenButton: $('#fullscreen-button'),
  typePanel: $('#type-panel'), faces: $('#faces'),
  toc: $('#toc'), tocList: $('#toc-list'), status: $('#status'),
  marks: $('#marks'), marksList: $('#marks-list'), marksEmpty: $('#marks-empty'),
  tabsBefore: $('.tabs.before'), tabsAfter: $('.tabs.after'),
  goto: $('#goto'), gotoInput: $('#goto-input'), back: $('#back'),
  progress: $('#progress'), clock: $('#clock'),
  continueBox: $('#continue'), emptyTitle: $('#empty-title'), shelf: $('#shelf'), shelfList: $('#shelf-list'),
  shelfFilter: $('#shelf-filter'), shelfEmpty: $('#shelf-empty'), shelfMore: $('#shelf-more'),
};
const shadow = ui.text.attachShadow({ mode: 'open' });

const state = {
  reading: false,      // the book (not the library) is on screen
  fullscreen: false,   // not remembered: the app always starts in a window
  book: null,          // parsed book, see parseEpub()
  record: null,        // this book's entry in config.library.books
  flow: null,          // the multi-column element inside the shadow root
  end: null,           // marker after the last chapter, used to count pages
  laidOut: false,      // the current flow has been paginated at least once
  page: 0,             // index of the left-most visible page (-1 = blank verso before page 1)
  total: 1,
  pitch: 1,            // px between the starts of two neighbouring pages
  sectionStarts: [],   // first page of every chapter file
  tocFlat: [],         // TOC entries in reading order, with .page
  anchor: null,        // the reader's place as a text anchor, see anchorAt()
  textIndex: [],       // per chapter: its text nodes and pictures, see textIndex()
  marks: [],           // bookmarks with the page each is on now
  back: null,          // where the last jump came from (a text anchor), for Back
};

/* ====================================================================== */
/* EPUB parsing                                                           */
/* ====================================================================== */

function safeDecode(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

/** Resolve `href` relative to the zip path `from`. Returns a decoded path and fragment. */
function resolve(from, href) {
  const base = 'https://book.invalid/' + from.split('/').map(encodeURIComponent).join('/');
  const url = new URL(href, base);
  return { path: safeDecode(url.pathname.slice(1)), hash: safeDecode(url.hash.slice(1)) };
}

function parseXml(text) {
  return new DOMParser().parseFromString(text, 'application/xml');
}

function parseDoc(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xhtml+xml');
  if (!doc.getElementsByTagName('parsererror').length) return doc;
  return new DOMParser().parseFromString(text, 'text/html');
}

const childrenNamed = (el, name) => [...el.children].filter((c) => c.localName === name);

async function parseEpub(data, fileName) {
  const zip = await JSZip.loadAsync(data);
  const readText = (path) => {
    const entry = zip.file(path);
    if (!entry) throw new Error(`the file is missing ${path}`);
    return entry.async('string');
  };

  const container = parseXml(await readText('META-INF/container.xml'));
  const opfPath = container.getElementsByTagNameNS('*', 'rootfile')[0]?.getAttribute('full-path');
  if (!opfPath) throw new Error('it has no package document');
  const opf = parseXml(await readText(opfPath));
  const meta = (name) => opf.getElementsByTagNameNS('*', name)[0]?.textContent.trim() || '';

  const manifest = new Map();
  const types = new Map();
  for (const item of opf.getElementsByTagNameNS('*', 'item')) {
    const info = {
      path: resolve(opfPath, item.getAttribute('href') || '').path,
      type: item.getAttribute('media-type') || '',
      props: (item.getAttribute('properties') || '').split(/\s+/),
    };
    manifest.set(item.getAttribute('id'), info);
    types.set(info.path, info.type);
  }

  const spineEl = opf.getElementsByTagNameNS('*', 'spine')[0];
  const spine = [...spineEl.getElementsByTagNameNS('*', 'itemref')]
    .map((ref) => manifest.get(ref.getAttribute('idref')))
    .filter((item) => item && zip.file(item.path));
  const chapterOf = new Map(spine.map((item, i) => [item.path, i]));

  /** Turn a link inside the book into an element id in our rendered flow. */
  const targetOf = (from, href) => {
    const { path, hash } = resolve(from, href);
    const i = chapterOf.get(path);
    if (i === undefined) return null;
    return hash ? `c${i}-${hash}` : `c${i}`;
  };

  const urls = new Map();
  const blobUrl = (path) => {
    if (!urls.has(path)) {
      const entry = zip.file(path);
      urls.set(path, entry
        ? entry.async('blob').then((b) => URL.createObjectURL(new Blob([b], { type: types.get(path) || '' })))
        : Promise.resolve(''));
    }
    return urls.get(path);
  };

  const rewriteCss = async (css, from) => {
    for (const [whole, , ref] of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
      if (/^(data|blob|https?):/i.test(ref)) continue;
      css = css.replace(whole, `url("${await blobUrl(resolve(from, ref).path)}")`);
    }
    return css.replace(/@import[^;]*;/g, '');
  };

  const seenCss = new Set();
  let css = '';
  const sections = [];
  for (const [i, item] of spine.entries()) {
    const doc = parseDoc(await readText(item.path));

    for (const link of doc.querySelectorAll('link[href]')) {
      if (!/stylesheet/i.test(link.getAttribute('rel') || '')) continue;
      const path = resolve(item.path, link.getAttribute('href')).path;
      if (seenCss.has(path) || !zip.file(path)) continue;
      seenCss.add(path);
      css += await rewriteCss(await readText(path), path) + '\n';
    }
    for (const style of doc.querySelectorAll('style')) {
      if (seenCss.has(style.textContent)) continue;
      seenCss.add(style.textContent);
      css += await rewriteCss(style.textContent, item.path) + '\n';
    }

    const section = document.createElement('section');
    section.className = 'op-chapter';
    section.id = `c${i}`;
    const body = doc.body || doc.getElementsByTagNameNS('*', 'body')[0];
    if (body) for (const node of body.childNodes) section.append(document.importNode(node, true));
    await prepareSection(section, item.path, i, blobUrl, targetOf);
    sections.push(section);
  }

  let toc = [];
  const nav = [...manifest.values()].find((m) => m.props.includes('nav'));
  if (nav && zip.file(nav.path)) toc = parseNav(parseDoc(await readText(nav.path)), nav.path, targetOf);
  if (!toc.length) {
    const ncx = manifest.get(spineEl.getAttribute('toc'))
      || [...manifest.values()].find((m) => m.type === 'application/x-dtbncx+xml');
    if (ncx && zip.file(ncx.path)) toc = parseNcx(parseXml(await readText(ncx.path)), ncx.path, targetOf);
  }

  const title = meta('title') || fileName.replace(/\.epub$/i, '');
  return {
    id: meta('identifier') || title,
    title,
    author: meta('creator'),
    shortTitle: title.split(/:\s/)[0],   // running heads use the title without its subtitle
    lang: meta('language') || 'en',
    css,
    sections,
    toc,
    async revoke() { for (const url of urls.values()) URL.revokeObjectURL(await url); },
  };
}

const UNSAFE = 'script, iframe, frame, frameset, object, embed, form, link, meta, base, title, style';

/** Make imported chapter content safe and self-contained. */
/** A paragraph of running text (the drop cap goes on the first one), not an
    empty line, a date or an epigraph. */
function isBodyText(p) {
  const text = p.textContent.trim();
  if (!/^[\p{P}\s]*[\p{L}\p{N}]/u.test(text)) return false;
  if (p.closest('blockquote')) return false;
  if (/text-align:\s*(right|center)/i.test(p.getAttribute('style') || '') || /right|center/i.test(p.getAttribute('align') || '')) return false;
  const only = p.children.length === 1 ? p.firstElementChild : null;   // all italic: a date or an epigraph
  return !(only && /^(em|i)$/.test(only.localName) && only.textContent.trim() === text);
}

/* The drop cap is the first letter; a dash or quote before it (dialogue)
   stays small beside it. Wrapped in elements rather than ::first-letter, which
   would enlarge the dash. The characters are unchanged, so text anchors hold. */
function dropCap(p) {
  const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const m = node.data.match(/^(\s*)([\p{P}\s]*?)([\p{L}\p{N}])/u);
    if (!m) {
      if (node.data.trim()) return;   // something other than punctuation comes first
      continue;
    }
    const [whole, lead, mark, letter] = m;
    const drop = document.createElement('span');
    drop.className = 'op-drop';
    if (mark) {
      const small = document.createElement('span');
      small.className = 'op-drop-mark';
      small.textContent = mark;
      drop.append(small);
    }
    drop.append(letter);
    node.data = node.data.slice(whole.length);
    node.before(...(lead ? [lead] : []), drop);
    return;
  }
}

async function prepareSection(section, from, index, blobUrl, targetOf) {
  section.querySelectorAll(UNSAFE).forEach((el) => el.remove());

  const jobs = [];
  for (const el of section.querySelectorAll('*')) {
    for (const { name, value } of [...el.attributes]) {
      if (/^on/i.test(name) || /^\s*javascript:/i.test(value)) el.removeAttribute(name);
    }
    // Ids are prefixed per chapter because different files often reuse them.
    if (el.id) el.id = `c${index}-${el.id}`;

    const tag = el.localName;
    if (tag === 'img' || tag === 'image') {
      const attr = tag === 'img' ? 'src' : el.hasAttribute('href') ? 'href' : 'xlink:href';
      const ref = el.getAttribute(attr);
      if (ref && !/^(data|blob):/i.test(ref)) {
        jobs.push(blobUrl(resolve(from, ref).path).then((url) => el.setAttribute(attr, url)));
      }
    } else if (tag === 'a') {
      const href = el.getAttribute('href') ?? el.getAttributeNS(XLINK, 'href');
      if (!href) continue;
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) el.dataset.external = href;
      else {
        const target = targetOf(from, href);
        if (target) el.dataset.target = target;
      }
      el.setAttribute('href', '#');
    }
  }
  await Promise.all(jobs);

  const heading = section.querySelector('h1, h2, h3');
  if (section.textContent.trim().length < 40 && section.querySelector('img, svg')) {
    section.classList.add('op-plate');
  } else if (heading) {
    section.classList.add('op-titled');
    const opening = [...section.querySelectorAll('p')].find((p) =>
      (heading.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING) && isBodyText(p));
    if (opening) {
      opening.classList.add('op-opening');
      dropCap(opening);
    }
  }
}

const cleanLabel = (el) => (el?.textContent || '').replace(/\s+/g, ' ').trim();

function parseNav(doc, from, targetOf) {
  const navs = [...doc.getElementsByTagNameNS('*', 'nav')];
  const nav = navs.find((n) => /\btoc\b/.test(n.getAttribute('epub:type') || '')) || navs[0];
  const walk = (ol) => childrenNamed(ol, 'li').map((li) => {
    const label = childrenNamed(li, 'a')[0] || childrenNamed(li, 'span')[0];
    const href = label?.getAttribute('href');
    const sub = childrenNamed(li, 'ol')[0];
    return { label: cleanLabel(label), target: href ? targetOf(from, href) : null, children: sub ? walk(sub) : [] };
  });
  const ol = nav && childrenNamed(nav, 'ol')[0];
  return ol ? walk(ol) : [];
}

function parseNcx(doc, from, targetOf) {
  const walk = (el) => childrenNamed(el, 'navPoint').map((point) => {
    const src = childrenNamed(point, 'content')[0]?.getAttribute('src');
    return {
      label: cleanLabel(point.getElementsByTagNameNS('*', 'text')[0]),
      target: src ? targetOf(from, src) : null,
      children: walk(point),
    };
  });
  const map = doc.getElementsByTagNameNS('*', 'navMap')[0];
  return map ? walk(map) : [];
}

const flatten = (entries) => entries.flatMap((e) => [e, ...flatten(e.children)]);


/* ====================================================================== */
/* Library                                                                */
/* ====================================================================== */

const fileName = (path) => path.split(/[\\/]/).pop();
const percent = (book) => `${Math.round((book.progress || 0) * 100)}%`;

async function pickBook() {
  const path = await tauri.dialog.open({
    multiple: false,
    directory: false,
    filters: [{ name: 'EPUB books', extensions: ['epub'] }],
  });
  if (path) openPath(path);
}

async function openPath(path, fromLibrary = false) {
  setStatus(`Opening ${fileName(path)}…`);
  try {
    const data = await tauri.core.invoke('read_book', { path });
    const book = await parseEpub(data, fileName(path));
    const now = new Date().toISOString();
    const record = (config.library.books[book.id] ??= {
      firstOpened: now,
      position: { section: 0, offset: 0 },
      progress: 0,
      typography: { ...DEFAULT_TYPE },
    });
    Object.assign(record, { path, title: book.title, author: book.author, lastOpened: now });
    config.settings.lastBook = book.id;
    persist('library');
    persist('settings');
    await mount(book, record);
    setStatus('');
    if (!config.settings.hintShown) {
      config.settings.hintShown = true;
      persist('settings');
      setStatus('Move the mouse to the top edge of the screen for controls', 5000);
    }
  } catch (err) {
    console.error(err);
    const reason = err?.message || String(err);
    if (fromLibrary && reason === 'file not found') {
      // The book was moved: let the reader show where it is now; its record (and page) is found again by identifier.
      setStatus(`${fileName(path)} is no longer where it was. Show where it is now.`, 9000);
      pickBook();
      return;
    }
    setStatus(`Couldn't open ${fileName(path)}: ${reason}.`
      + (reason === 'file not found' ? ' If you moved it, open it again from its new place — your page is kept.' : ''), 9000);
  }
}

function openRecord(id) {
  const record = config.library.books[id];
  if (!record) return;
  if (state.book?.id === id) {
    // Already loaded: just put it back on the desk.
    record.lastOpened = new Date().toISOString();
    config.settings.lastBook = id;
    persist('library');
    persist('settings');
    showBook();
  } else {
    openPath(record.path, true);
  }
}

function removeRecord(id) {
  delete config.library.books[id];
  if (config.settings.lastBook === id) config.settings.lastBook = null;
  persist('library');
  persist('settings');
  renderLibrary();
}

function describe(book) {
  const parts = [];
  if (book.page) parts.push(`page ${book.page} of ${book.total}`);
  parts.push(percent(book));
  return parts.join(' · ');
}

const SHELF_RECENT = 12;   // books shown before "Show all"; the filter appears above this
const shelf = { showAll: false };

/** Lower case without accents, so "e" finds "é". */
const fold = (text) => (text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

function shelfBooks() {
  const books = Object.entries(config.library.books)
    .map(([id, book]) => ({ id, ...book }))
    .sort((a, b) => (b.lastOpened || '').localeCompare(a.lastOpened || ''));
  const words = fold(ui.shelfFilter.value).split(/\s+/).filter(Boolean);
  if (!words.length) return { all: books, shown: shelf.showAll ? books : books.slice(0, SHELF_RECENT) };
  const shown = books.filter((book) => {
    const text = fold(`${book.title} ${book.author}`);
    return words.every((word) => text.includes(word));
  });
  return { all: books, shown };
}

function renderLibrary() {
  const { all: books, shown } = shelfBooks();
  const last = config.library.books[config.settings.lastBook];

  ui.continueBox.hidden = !last;
  ui.emptyTitle.hidden = Boolean(last);
  if (last) {
    $('#continue-title').textContent = last.title.split(/:\s/)[0];
    $('#continue-meta').textContent = [last.author, describe(last)].filter(Boolean).join(' — ');
  }

  ui.shelf.hidden = !books.length;
  ui.shelfFilter.hidden = books.length <= SHELF_RECENT;
  ui.shelfEmpty.hidden = shown.length > 0;
  const hidden = books.length - shown.length;
  ui.shelfMore.hidden = Boolean(ui.shelfFilter.value.trim()) || hidden <= 0;
  ui.shelfMore.textContent = `Show all ${books.length} books`;
  ui.shelfList.replaceChildren(...shown.map((book) => {
    const li = document.createElement('li');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'open';
    open.title = book.path;
    const title = document.createElement('span');
    title.className = 'book-title';
    title.textContent = book.title;
    if (book.author) {
      const author = document.createElement('span');
      author.className = 'book-author';
      author.textContent = book.author;
      title.append(author);
    }
    const meta = document.createElement('span');
    meta.className = 'book-meta';
    const date = book.lastOpened
      ? new Date(book.lastOpened).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
      : '';
    meta.textContent = `${percent(book)} · ${date}`;
    open.append(title, meta);
    open.addEventListener('click', () => openRecord(book.id));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = '×';
    remove.title = 'Remove from library (the file is not deleted)';
    remove.setAttribute('aria-label', `Remove ${book.title} from library`);
    remove.addEventListener('click', () => removeRecord(book.id));

    li.append(open, remove);
    return li;
  }));
}

function showLibrary() {
  closePanels();
  ui.shelfFilter.value = '';
  shelf.showAll = false;
  state.reading = false;
  ui.bar.classList.remove('show');
  ui.book.hidden = true;
  ui.progress.hidden = true;
  hideBack();
  updateClock();
  ui.welcome.hidden = false;
  document.title = 'One Page';
  renderLibrary();
  $('#continue-button').focus();
}

function showBook() {
  state.reading = true;
  ui.welcome.hidden = true;
  ui.book.hidden = false;
  ui.progress.hidden = false;
  document.title = `${state.book.title} — One Page`;
  relayout();
}

/* ====================================================================== */
/* Rendering and pagination                                               */
/* ====================================================================== */

async function mount(book, record) {
  await state.book?.revoke();
  state.book = book;
  state.record = record;
  ui.title.textContent = book.title;

  const bookCss = document.createElement('style');
  bookCss.textContent = book.css;
  const ownCss = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'flow.css' });
  const cssReady = new Promise((done) => { ownCss.onload = ownCss.onerror = done; });

  const flow = document.createElement('div');
  flow.className = 'flow';
  flow.lang = book.lang;
  const end = document.createElement('div');
  end.className = 'op-end';
  flow.append(...book.sections, end);
  shadow.replaceChildren(bookCss, ownCss, flow);

  Object.assign(state, { flow, end, page: 0, laidOut: false, tocFlat: flatten(book.toc), textIndex: [], marks: [], back: null });
  hideBack();
  closePanels();
  state.reading = true;
  ui.welcome.hidden = true;
  ui.book.hidden = false;
  ui.progress.hidden = false;
  document.title = `${book.title} — One Page`;

  await cssReady;
  await Promise.all([...flow.querySelectorAll('img')].map((img) => img.decode().catch(() => {})));
  await loadFaces({ ...DEFAULT_TYPE, ...record.typography }.face);
  layout(record.position);
  await document.fonts.ready;
  relayout();
}

/** Size the book to the window and paginate. `anchor` is where to stay. */
function layout(anchor) {
  if (!state.flow || !state.reading) return;
  const two = config.settings.twoPages;
  const type = { ...DEFAULT_TYPE, ...state.record.typography };
  const face = TYPEFACES[type.face] || TYPEFACES.garamond;

  const ratio = 0.68;                       // page width : height
  const room = 64;                          // binding, page edges and breathing space
  const pageH = Math.floor(Math.min(innerHeight - room, (innerWidth - room) / (two ? 2 : 1) / ratio));
  const pageW = Math.floor(pageH * ratio);

  const font = (pageW / 30) * type.scale * face.size;
  const lh = Math.round(font * type.spacing);
  const top = Math.round(pageH * 0.09);
  const textH = Math.floor((pageH - top - pageH * 0.085) / lh) * lh;   // whole lines only
  const inner = Math.round(pageW * (two ? 0.09 : 0.1));
  const outer = Math.round(pageW * (two ? 0.115 : 0.1));
  const textW = pageW - inner - outer;
  const gap = two ? inner * 2 : inner + outer;

  const px = {
    '--page-w': pageW, '--page-h': pageH, '--font': font, '--lh': lh,
    '--m-top': top, '--m-bottom': pageH - top - textH, '--m-inner': inner, '--m-outer': outer,
    '--text-h': textH, '--gap': gap,
    '--clip-w': two ? textW * 2 + gap : textW,
    '--clip-x': two ? outer : inner,
  };
  for (const [name, value] of Object.entries(px)) ui.book.style.setProperty(name, value + 'px');
  ui.book.style.setProperty('--cols', two ? 2 : 1);
  ui.book.style.setProperty('--book-font', face.stack);
  ui.book.classList.toggle('single', !two);
  state.pitch = textW + gap;

  state.total = pageOf(state.end) + 1;
  state.sectionStarts = state.book.sections.map(pageOf);
  for (const entry of state.tocFlat) {
    const el = findTarget(entry.target);
    entry.page = el ? pageOf(el) : -1;
  }
  placeBookmarks();
  state.laidOut = true;
  goTo(pageOfAnchor(anchor), true, Number.isFinite(anchor?.offset) ? anchor : null);
  if (!ui.back.hidden) labelBack();
  updateClock();
}

/** Re-paginate (after resize, type or view change) without losing the place. */
function relayout(change) {
  if (!state.flow || !state.reading || !state.laidOut) { change?.(); return; }
  const anchor = state.anchor;
  change?.();
  layout(anchor);
}

function pageOf(el) {
  const left = el.getBoundingClientRect().left - state.flow.getBoundingClientRect().left;
  return Math.max(0, Math.floor((left + 2) / state.pitch));
}

function findTarget(target) {
  if (!target) return null;
  // Fall back to the chapter itself when the fragment pointed at <body>.
  return shadow.getElementById(target) || shadow.getElementById(target.split('-')[0]);
}

/* Places in the book are stored as a text anchor: chapter + the number of
   characters into it (a picture counts as one). Unlike a page number it
   survives re-pagination at any window size, typeface or type size. */

const PICTURES = new Set(['img', 'svg', 'video']);

/** A chapter's text nodes and pictures in reading order, with where each starts. */
function textIndex(section) {
  if (state.textIndex[section]) return state.textIndex[section];
  const walker = document.createTreeWalker(state.book.sections[section], NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => (node.nodeType === Node.TEXT_NODE
      ? (node.parentElement.closest('svg') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
      : (PICTURES.has(node.localName) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP)),
  });
  const items = [], starts = [];
  let text = '';
  for (let node; (node = walker.nextNode());) {
    items.push(node);
    starts.push(text.length);
    text += node.nodeType === Node.TEXT_NODE ? node.data : '￼';
  }
  return (state.textIndex[section] = { items, starts, text });
}

const itemLength = (node) => (node.nodeType === Node.TEXT_NODE ? node.length : 1);

/** First index in [lo, hi) where test() is true; indexes where it gives null are skipped. */
function firstTrue(lo, hi, test) {
  let found = hi;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    let probe = mid, result = null;
    while (probe < hi && (result = test(probe)) === null) probe++;
    if (result === false) lo = probe + 1;
    else { if (result) found = probe; hi = mid; }
  }
  return found;
}

const pageAtX = (x, flowLeft) => Math.max(0, Math.floor((x - flowLeft + 2) / state.pitch));

/** Page of character k of a text node (or of a picture); null when it has no box. */
function pageAt(node, k, flowLeft) {
  let rect;
  if (node.nodeType === Node.TEXT_NODE) {
    const range = document.createRange();
    range.setStart(node, k);
    range.setEnd(node, k + 1);
    rect = range.getClientRects()[0];
  } else {
    rect = node.getClientRects()[0];
  }
  return rect ? pageAtX(rect.left, flowLeft) : null;
}

/** Where `page` begins: the first character (or picture) on it or after it. */
function anchorAt(page) {
  page = Math.max(0, page);
  const starts = state.sectionStarts;
  let section = 0;
  while (section + 1 < starts.length && starts[section + 1] <= page) section++;
  const { items, starts: at, text } = textIndex(section);
  const left = state.flow.getBoundingClientRect().left;
  const i = firstTrue(0, items.length, (j) => {
    const node = items[j];
    const rects = node.nodeType === Node.TEXT_NODE ? rangeOver(node).getClientRects() : node.getClientRects();
    return rects.length ? pageAtX(rects[rects.length - 1].left, left) >= page : null;
  });
  // A page with none of the chapter's text (an empty page after its end):
  // anchor to the chapter's last character, so the place is never empty.
  if (i === items.length) return { section, offset: lastBoxed(section, left)?.offset ?? text.length };
  const node = items[i];
  const k = firstTrue(0, itemLength(node), (c) => {
    const p = pageAt(node, c, left);
    return p === null ? null : p >= page;
  });
  return { section, offset: at[i] + k };
}

/** The chapter's last character (or picture) that has a box, with its page. */
function lastBoxed(section, flowLeft) {
  const { items, starts: at } = textIndex(section);
  for (let j = items.length - 1; j >= 0; j--) {
    for (let k = itemLength(items[j]) - 1; k >= 0; k--) {
      const page = pageAt(items[j], k, flowLeft);
      if (page !== null) return { offset: at[j] + k, page };
    }
  }
  return null;
}

function rangeOver(node) {
  const range = document.createRange();
  range.selectNodeContents(node);
  return range;
}

function pageOfAnchor({ section = 0, offset, frac = 0 } = {}) {
  const starts = state.sectionStarts;
  const i = Math.min(section, starts.length - 1);
  if (!(i >= 0)) return 0;
  const end = i + 1 < starts.length ? starts[i + 1] : state.total;
  if (!Number.isFinite(offset)) {
    // Stored by an earlier version: a fraction of the chapter's pages.
    return Number.isFinite(frac) ? starts[i] + Math.floor(frac * (end - starts[i]) + 0.01) : starts[i];
  }
  const { items, starts: at } = textIndex(i);
  const left = state.flow.getBoundingClientRect().left;
  let j = Math.max(0, firstTrue(0, at.length, (x) => at[x] > offset) - 1);
  // Collapsed white space has no box: use the next character that has one.
  for (let k = Math.max(0, offset - (at[j] ?? 0)); j < items.length; j++, k = 0) {
    for (const len = itemLength(items[j]); k < len; k++) {
      const page = pageAt(items[j], k, left);
      if (page !== null) return page;
    }
  }
  // Past the text (saved on an empty page by an earlier version): its last page with text.
  return lastBoxed(i, left)?.page ?? starts[i];
}

/* ====================================================================== */
/* Navigation                                                             */
/* ====================================================================== */

/* In two-page view the book opens like a printed one: page 1 is on the
   right, so left pages always carry even numbers. state.page is the left
   page index (-1 is the blank page facing page 1). */
function goTo(page, force = false, anchor = null) {
  if (!state.flow || !state.reading || !state.laidOut) return;
  // The text reflowed since it was paginated (a late font): re-paginate first, keeping the place.
  if (!force && pageOf(state.end) + 1 !== state.total) return relayout();
  const two = config.settings.twoPages;
  page = Math.max(two ? -1 : 0, Math.min(page, state.total - 1));
  if (two && page % 2 === 0) page -= 1;
  if (page === state.page && !force) return;
  state.page = page;
  state.flow.style.transform = `translateX(${-page * state.pitch}px)`;
  // Re-pagination passes the place it keeps, so repeated changes never drift it.
  state.anchor = anchor || anchorAt(page);
  const visible = decorate();
  drawBookmarks();

  Object.assign(state.record, {
    position: state.anchor,
    page: visible[0] + 1,
    total: state.total,
    progress: (visible.at(-1) + 1) / state.total,
  });
  persist('library');
}

const step = () => (config.settings.twoPages ? 2 : 1);
const next = () => goTo(state.page + step());
const prev = () => goTo(state.page - step());

function jump(target) {
  const el = findTarget(target);
  if (el) leap(pageOf(el));
}

/* Back: a jump away from the reading place (contents, link, bookmark, page
   number) remembers where it came from. Going back swaps the
   two places, so Backspace twice returns to where the jump led. */

/** Go to a page far away, remembering the place left behind. */
function leap(page) {
  const from = state.anchor, before = state.page;
  goTo(page);
  if (state.page === before) return;
  state.back = from;
  showBack();
}

function goBack() {
  if (!state.back) return;
  const to = state.back;
  state.back = state.anchor;
  goTo(pageOfAnchor(to), false, to);
  showBack();
}

let backTimer;
function showBack() {
  labelBack();
  ui.back.hidden = false;
  clearTimeout(backTimer);
  backTimer = setTimeout(hideBack, 10000);   // Backspace keeps working after it fades
}

const labelBack = () => { ui.back.textContent = `← Back to page ${pageOfAnchor(state.back) + 1}`; };

function hideBack() {
  clearTimeout(backTimer);
  ui.back.hidden = true;
}

/* Go to page: typing a digit while reading opens the box with that digit. */
function openGoto(digit) {
  closePanels();
  ui.gotoInput.value = digit;
  $('#goto-total').textContent = `of ${state.total}`;
  ui.goto.hidden = false;
  ui.gotoInput.focus();
}

function closeGoto() {
  ui.goto.hidden = true;
  ui.gotoInput.blur();
}

function submitGoto() {
  const n = parseInt(ui.gotoInput.value, 10);
  closeGoto();
  if (n > 0) leap(Math.min(n, state.total) - 1);
}

function sectionTitle(page) {
  let label = '';
  for (const entry of state.tocFlat) if (entry.page >= 0 && entry.page <= page) label = entry.label;
  return label;
}

/** Fill in running heads and folios; returns the visible page indexes. */
function decorate() {
  const slots = config.settings.twoPages
    ? [[ui.verso, state.page], [ui.recto, state.page + 1]]
    : [[ui.recto, state.page]];
  for (const [el, n] of slots) {
    const blank = n < 0 || n >= state.total;
    const opening = state.sectionStarts.includes(n);
    $('.folio', el).textContent = blank ? '' : n + 1;
    $('.head', el).textContent = blank || opening ? ''
      : el === ui.verso ? state.book.shortTitle
      : sectionTitle(n) || state.book.shortTitle;
  }
  const visible = slots.map(([, n]) => n).filter((n) => n >= 0 && n < state.total);
  if (!visible.length) visible.push(0);
  ui.book.style.setProperty('--read', state.total > 1 ? visible.at(-1) / (state.total - 1) : 0);
  ui.where.textContent = `${visible.map((n) => n + 1).join('–')} of ${state.total}`;
  const read = (visible.at(-1) + 1) / state.total;
  ui.progress.style.setProperty('--progress', read);
  ui.progress.title = `${Math.round(read * 100)}% read`;
  return visible;
}

/* ====================================================================== */
/* Picture viewer                                                         */
/* ====================================================================== */

/* Shows the pictures of the visible page(s) one at a time, fitted to the window.
   Tiny decorations (icons, ornaments) are left out. */
const viewer = { pictures: [], index: 0 };

/** The picture's source URL, or null when it is not a picture worth showing. */
function pictureSource(el) {
  if (el.localName === 'img') {
    if (!el.currentSrc || (el.naturalWidth < 64 && el.naturalHeight < 64)) return null;
    return el.currentSrc;
  }
  const image = el.querySelector('image');   // an <svg> wrapping a raster picture (often the cover)
  return image?.getAttribute('href') || image?.getAttributeNS(XLINK, 'href') || null;
}

function visiblePictures() {
  const first = state.page, last = state.page + step() - 1;
  return [...shadow.querySelectorAll('img, svg')].filter((el) => {
    if (!pictureSource(el) || !el.getClientRects().length) return false;
    const page = pageOf(el);
    return page >= first && page <= last;
  });
}

function captionOf(el) {
  const figure = el.closest('figure');
  const caption = cleanLabel(figure?.querySelector('figcaption'));
  return caption || (el.getAttribute('alt') || '').trim();
}

function openViewer(start = null) {
  viewer.pictures = visiblePictures();
  if (!viewer.pictures.length) return setStatus('There are no pictures on this page.', 3000);
  viewer.index = Math.max(0, viewer.pictures.indexOf(start));
  closePanels();
  $('#viewer').hidden = false;
  showPicture(0);
}

function closeViewer() {
  $('#viewer').hidden = true;
  $('#viewer-image').removeAttribute('src');
}

const viewerOpen = () => !$('#viewer').hidden;

/** Scale the picture (up or down) to the largest size that fits the window. */
function fitPicture() {
  const img = $('#viewer-image');
  if (!img.naturalWidth) return;
  const scale = Math.min((innerWidth - 140) / img.naturalWidth, (innerHeight - 100) / img.naturalHeight);
  img.style.width = `${Math.round(img.naturalWidth * scale)}px`;
  img.style.height = `${Math.round(img.naturalHeight * scale)}px`;
}

function showPicture(delta) {
  const count = viewer.pictures.length;
  viewer.index = Math.max(0, Math.min(viewer.index + delta, count - 1));
  const el = viewer.pictures[viewer.index];
  const caption = captionOf(el);
  $('#viewer-image').src = pictureSource(el);
  $('#viewer-image').alt = caption;
  $('#viewer-caption').textContent = caption;
  $('#viewer-count').textContent = count > 1 ? `${viewer.index + 1} / ${count}` : '';
  for (const button of $('#viewer').querySelectorAll('.viewer-step')) {
    button.hidden = count < 2;
    button.disabled = viewer.index + Number(button.dataset.step) < 0 || viewer.index + Number(button.dataset.step) >= count;
  }
}

/* ====================================================================== */
/* Bookmarks                                                              */
/* ====================================================================== */

/* record.bookmarks holds text anchors in reading order, each with the words
   it starts at (to show in the list, and to find the place again should the
   book file change). Their pages are worked out again after every layout. */

function placeBookmarks() {
  state.marks = (state.record.bookmarks || []).map((mark, i) => ({ mark, page: bookmarkPage(mark), color: markColor(mark, i) }));
}

function bookmarkPage({ section, offset, snippet }) {
  section = Math.min(section, state.sectionStarts.length - 1);
  const { text } = textIndex(section);
  if (snippet && !text.startsWith(snippet, offset)) {
    const found = text.indexOf(snippet);
    if (found >= 0) offset = found;
  }
  return pageOfAnchor({ section, offset });
}

/* Ribbon colours. A bookmark keeps the one it was given; a new one takes a colour
   no other bookmark in the book has, while there is one. */
const MARK_COLORS = ['#d8503c', '#e3a12f', '#5ea84f', '#4a8fd0', '#a65bb0', '#33a99c'];
const markColor = (mark, i) => MARK_COLORS[(mark.color ?? i) % MARK_COLORS.length];

function freeColor(marks) {
  const used = marks.map((mark, i) => (mark.color ?? i) % MARK_COLORS.length);
  const free = MARK_COLORS.findIndex((_, c) => !used.includes(c));
  return free >= 0 ? free : marks.length % MARK_COLORS.length;
}

/** The stored words for display, cut at the last whole word. */
const snippetText = (mark) => (mark.snippet || '').replace(/[\s\uFFFC]+/g, ' ').trim().replace(/\s+\S*$/, '…') || 'Picture';

/** B: bookmark the left page (the right one on the opening spread), or remove the bookmarks on the visible pages. */
function toggleBookmark() {
  const record = state.record;
  const first = Math.max(0, state.page), last = state.page + step() - 1;
  const here = state.marks.filter(({ page }) => page >= first && page <= last).map(({ mark }) => mark);
  if (here.length) {
    record.bookmarks = record.bookmarks.filter((mark) => !here.includes(mark));
    setStatus(here.length > 1 ? 'Bookmarks removed' : 'Bookmark removed', 2000);
  } else {
    const anchor = anchorAt(first);
    const snippet = textIndex(anchor.section).text.slice(anchor.offset, anchor.offset + 80);
    const color = freeColor(record.bookmarks || []);
    record.bookmarks = [...(record.bookmarks || []), { ...anchor, snippet, color, created: new Date().toISOString() }]
      .sort((a, b) => a.section - b.section || a.offset - b.offset);
    setStatus('Bookmarked', 2000);
  }
  bookmarksChanged();
}

function removeBookmark(mark) {
  state.record.bookmarks = state.record.bookmarks.filter((m) => m !== mark);
  bookmarksChanged();
}

function bookmarksChanged() {
  persist('library');
  placeBookmarks();
  drawBookmarks();
  if (ui.marks.classList.contains('open')) renderMarks();
}

/** A ribbon on each visible page that is bookmarked; tabs on the book's edges for the bookmarks before and after. */
function drawBookmarks() {
  const two = config.settings.twoPages;
  const slots = two ? [[ui.verso, state.page], [ui.recto, state.page + 1]] : [[ui.recto, state.page]];
  for (const [el, n] of slots) {
    const here = state.marks.find(({ page }) => page === n);
    el.classList.toggle('marked', Boolean(here));
    if (here) el.style.setProperty('--mark', here.color);
  }
  const first = state.page, last = state.page + step() - 1;
  const tab = ({ mark, page, color }) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tab';
    button.style.setProperty('--mark', color);
    button.dataset.page = page;
    button.title = `Page ${page + 1} — ${snippetText(mark)}`;
    return button;
  };
  ui.tabsBefore.replaceChildren(...state.marks.filter(({ page }) => page < first).map(tab));
  ui.tabsAfter.replaceChildren(...state.marks.filter(({ page }) => page > last).map(tab));
}

function renderMarks() {
  const first = state.page, last = state.page + step() - 1;
  ui.marksEmpty.hidden = state.marks.length > 0;
  ui.marksList.replaceChildren(...state.marks.map(({ mark, page, color }) => {
    const li = document.createElement('li');
    li.style.setProperty('--mark', color);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'open';
    open.classList.toggle('current', page >= first && page <= last);
    const place = document.createElement('span');
    place.className = 'place';
    const chapter = document.createElement('span');
    chapter.textContent = sectionTitle(page) || state.book.shortTitle;
    const pg = document.createElement('span');
    pg.className = 'pg';
    pg.textContent = page + 1;
    place.append(chapter, pg);
    const snippet = document.createElement('span');
    snippet.className = 'snippet';
    snippet.textContent = snippetText(mark);
    open.append(place, snippet);
    open.addEventListener('click', () => { closePanels(); leap(page); });

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = '×';
    remove.title = 'Remove bookmark';
    remove.addEventListener('click', () => removeBookmark(mark));

    li.append(open, remove);
    return li;
  }));
}

function toggleMarks() {
  if (!state.reading) return;
  if (ui.marks.classList.contains('open')) return closePanels();
  closePanels();
  renderMarks();
  ui.marks.classList.add('open');
  $('.current', ui.marks)?.scrollIntoView({ block: 'center' });
}

/* ====================================================================== */
/* Panels: contents drawer, typography                                    */
/* ====================================================================== */

function renderToc() {
  const visibleLast = state.page + step() - 1;
  let current = null;
  for (const entry of state.tocFlat) if (entry.page >= 0 && entry.page <= visibleLast) current = entry;

  const build = (entries) => {
    const ol = document.createElement('ol');
    for (const entry of entries) {
      const li = document.createElement('li');
      if (entry.target) {
        const button = document.createElement('button');
        button.type = 'button';
        const label = document.createElement('span');
        label.textContent = entry.label;
        const pg = document.createElement('span');
        pg.className = 'pg';
        pg.textContent = entry.page >= 0 ? entry.page + 1 : '';
        button.append(label, pg);
        button.classList.toggle('current', entry === current);
        button.addEventListener('click', () => { closePanels(); jump(entry.target); });
        li.append(button);
      } else {
        const group = document.createElement('span');
        group.className = 'group';
        group.textContent = entry.label;
        li.append(group);
      }
      if (entry.children.length) li.append(build(entry.children));
      ol.append(li);
    }
    return ol;
  };
  ui.tocList.replaceChildren(state.tocFlat.length ? build(state.book.toc) : 'This book has no table of contents.');
}

function toggleToc() {
  if (!state.reading) return;
  if (ui.toc.classList.contains('open')) return closePanels();
  closePanels();
  renderToc();
  ui.toc.classList.add('open');
  $('.current', ui.toc)?.scrollIntoView({ block: 'center' });
}

function renderTypePanel() {
  const type = { ...DEFAULT_TYPE, ...state.record.typography };
  ui.faces.replaceChildren(...Object.entries(TYPEFACES).map(([key, face]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.classList.toggle('current', key === type.face);
    const sample = document.createElement('span');
    sample.className = 'sample';
    sample.style.fontFamily = face.stack;
    sample.textContent = 'Aa';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = face.name;
    button.append(sample, name);
    button.addEventListener('click', () => setTypography({ face: key }));
    return button;
  }));
  $('#scale-out').textContent = `${Math.round(type.scale * 100)}%`;
  $('#spacing-out').textContent = type.spacing.toFixed(1);
  $('#watch-toggle').checked = config.settings.watch;
}

function toggleTypePanel() {
  if (!state.reading) return;
  if (!ui.typePanel.hidden) return closePanels();
  closePanels();
  renderTypePanel();
  ui.typePanel.hidden = false;
  ui.typeButton.classList.add('active');
  ui.bar.classList.add('show');
}

/** Change this book's typography and re-paginate, keeping the place. */
function setTypography(patch) {
  if (!state.reading) return;
  const apply = () => {
    relayout(() => {
      state.record.typography = { ...DEFAULT_TYPE, ...state.record.typography, ...patch };
      persist('library');
    });
    if (!ui.typePanel.hidden) renderTypePanel();
  };
  if (patch.face) loadFaces(patch.face).then(apply); else apply();
}

/* Load the typeface (regular, italic, bold) for every character in the book
   before paginating. Web fonts otherwise arrive piecemeal (accented letters
   are a separate file) after the pages are counted, and WebKit does not
   report it, so the page count would be stale. */
function loadFaces(face) {
  const stack = (TYPEFACES[face] || TYPEFACES.garamond).stack;
  const chars = [...new Set(state.flow.textContent)].join('');
  return Promise.all(['', 'italic ', 'bold ', 'italic bold ']
    .map((style) => document.fonts.load(`${style}16px ${stack}`, chars).catch(() => {})));
}

function adjustTypography(key, delta) {
  const [low, high] = TYPE_LIMITS[key];
  const current = { ...DEFAULT_TYPE, ...state.record?.typography }[key];
  setTypography({ [key]: Math.round(Math.min(high, Math.max(low, current + delta)) * 100) / 100 });
}

function closePanels() {
  ui.toc.classList.remove('open');
  if (!ui.goto.hidden) closeGoto();
  ui.marks.classList.remove('open');
  ui.typePanel.hidden = true;
  ui.typeButton.classList.remove('active');
  if (!ui.bar.matches(':hover')) ui.bar.classList.remove('show');
}

const panelOpen = () => ui.toc.classList.contains('open') || ui.marks.classList.contains('open') || !ui.typePanel.hidden;

/* ====================================================================== */
/* Window: view mode, full screen, status                                 */
/* ====================================================================== */

let statusTimer;
function setStatus(message, timeout = 0) {
  clearTimeout(statusTimer);
  ui.status.textContent = message;
  ui.status.hidden = !message;
  if (message && timeout) statusTimer = setTimeout(() => setStatus(''), timeout);
}

function updateBarLabels() {
  ui.viewButton.textContent = config.settings.twoPages ? 'One page' : 'Two pages';
  ui.fullscreenButton.textContent = state.fullscreen ? 'Exit full screen' : 'Full screen';
}

function toggleView() {
  relayout(() => {
    config.settings.twoPages = !config.settings.twoPages;
    persist('settings');
  });
  updateBarLabels();
}

async function setFullscreen(on) {
  state.fullscreen = on;
  updateBarLabels();
  updateClock();
  await appWindow.setFullscreen(on);
}

/* A small wall clock beside the book, shown only when reading full screen. */
const CLOCK_SHARE = 0.8, CLOCK_MIN = 110, CLOCK_MAX = 280;   // share of the space right of the book; px limits
{
  const marks = [];
  // Numerals at 12, 3, 6 and 9 sit on the rim in place of the marks there
  // (two minutes either side for the wider "12", one for the others).
  const clear = (i) => { const d = Math.min(i % 15, 15 - (i % 15)); return d <= (i === 0 || i >= 58 || i <= 2 ? 2 : 1); };
  for (let i = 0; i < 60; i++) {
    if (clear(i)) continue;
    const bar = i % 5 === 0;   // the other hours get a long bar
    marks.push(`<line class="tick${bar ? ' hour bar' : ''}" y1="-80" y2="${bar ? -64 : -76}" transform="rotate(${i * 6})"/>`);
  }
  ['12', '3', '6', '9'].forEach((numeral, i) => {
    const a = (i * Math.PI) / 2;
    marks.push(`<text class="numeral" x="${(Math.sin(a) * 68).toFixed(1)}" y="${(-Math.cos(a) * 68).toFixed(1)}">${numeral}</text>`);
  });
  $('#clock-marks').innerHTML = marks.join('');

  // Dive bezel (ring 83–96): triangle at 0, numerals every 10 minutes, a bar
  // at the other fives and minute ticks over the first quarter hour.
  const bezel = ['<path class="bezel-pip" d="M0 -84.5 L-5.5 -94.5 L5.5 -94.5 Z"/><circle class="lume" cy="-91.8" r="1.5"/>'];
  for (let i = 1; i < 60; i++) {
    const at = `transform="rotate(${i * 6})"`;
    if (i % 10 === 0) bezel.push(`<text class="bezel-num" y="-89.5" ${at}>${i}</text>`);
    else if (i % 5 === 0) bezel.push(`<rect class="bezel-bar" x="-1.1" y="-94" width="2.2" height="9" ${at}/>`);
    else if (i < 15) bezel.push(`<line class="bezel-tick" y1="-93.5" y2="-87.5" ${at}/>`);
  }
  $('#clock-bezel-marks').innerHTML = bezel.join('');
}
let clockTimer;

function tickClock() {
  const now = new Date();
  const seconds = now.getSeconds();
  const minutes = now.getMinutes() + seconds / 60;
  $('#clock-hour').setAttribute('transform', `rotate(${(now.getHours() % 12) * 30 + minutes / 2})`);
  $('#clock-minute').setAttribute('transform', `rotate(${minutes * 6})`);
  $('#clock-second').setAttribute('transform', `rotate(${seconds * 6})`);
  clockTimer = setTimeout(tickClock, 1000 - now.getMilliseconds());   // on the next whole second
}

function updateClock() {
  // Only where there is room between the book and the screen edge.
  const room = state.reading && !ui.book.hidden ? innerWidth - ui.book.getBoundingClientRect().right : 0;
  const size = Math.min(CLOCK_MAX, Math.floor(room * CLOCK_SHARE));
  const show = config.settings.watch && state.fullscreen && size >= CLOCK_MIN;
  if (show) {
    // Centred in the space beside the book, as far from the bottom as from the side.
    const margin = Math.round((room - size) / 2);
    Object.assign(ui.clock.style, { width: `${size}px`, height: `${size}px`, right: `${margin}px`, bottom: `${Math.min(margin, 40)}px` });
  }
  if (show !== ui.clock.hasAttribute('hidden')) return;
  ui.clock.toggleAttribute('hidden', !show);   // an SVG element has no .hidden property
  clearTimeout(clockTimer);
  if (show) tickClock();
}

function openExternal(url) {
  tauri.opener.openUrl(url).catch((err) => setStatus(`Couldn't open link: ${err}`, 6000));
}

function showHelp() {
  closePanels();
  $('#help').showModal();
}

function showAbout() {
  tauri.app.getVersion()
    .then((version) => { $('#about-version').textContent = `Version ${version}`; })
    .catch(() => {});
  $('#about').showModal();
}

/* ====================================================================== */
/* Wiring                                                                 */
/* ====================================================================== */

$('#about-button').addEventListener('click', showAbout);
$('#help-button').addEventListener('click', showHelp);
$('#bar-help-button').addEventListener('click', showHelp);
for (const dialog of document.querySelectorAll('dialog.sheet')) {
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog || event.target.closest('.close')) dialog.close();   // the backdrop or ×
    else if (event.target.dataset.url) openExternal(event.target.dataset.url);
  });
}

$('#choose').addEventListener('click', pickBook);
$('#continue-button').addEventListener('click', () => openRecord(config.settings.lastBook));
ui.shelfFilter.addEventListener('input', renderLibrary);
ui.shelfFilter.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    ui.shelfList.querySelector('.open')?.click();
  } else if (event.key === 'Escape' && ui.shelfFilter.value) {
    event.stopPropagation();
    ui.shelfFilter.value = '';
    renderLibrary();
  }
});
ui.shelfMore.addEventListener('click', () => {
  shelf.showAll = true;
  renderLibrary();
});
$('#library-button').addEventListener('click', showLibrary);
$('#toc-button').addEventListener('click', toggleToc);
$('#marks-button').addEventListener('click', toggleMarks);
ui.typeButton.addEventListener('click', toggleTypePanel);
ui.viewButton.addEventListener('click', toggleView);
ui.fullscreenButton.addEventListener('click', () => setFullscreen(!state.fullscreen));
$('#watch-toggle').addEventListener('change', (event) => {
  config.settings.watch = event.target.checked;
  persist('settings');
  updateClock();
});
ui.back.addEventListener('click', goBack);
ui.gotoInput.addEventListener('input', () => {
  ui.gotoInput.value = ui.gotoInput.value.replace(/\D/g, '').slice(0, 6);
});
ui.gotoInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') submitGoto();
  else if (event.key === 'Escape') closeGoto();
  else return;
  event.preventDefault();
  event.stopPropagation();
});
ui.gotoInput.addEventListener('blur', () => { ui.goto.hidden = true; });
for (const button of ui.typePanel.querySelectorAll('[data-adjust]')) {
  button.addEventListener('click', () => adjustTypography(button.dataset.adjust, Number(button.dataset.delta)));
}

// Pictures and links inside the book.
shadow.addEventListener('click', (event) => {
  const picture = event.target.closest('img, svg');
  if (picture && pictureSource(picture)) {
    event.preventDefault();
    event.stopPropagation();
    return openViewer(picture);
  }
  const link = event.target.closest('a');
  if (!link) return;
  event.preventDefault();
  event.stopPropagation();
  if (link.dataset.target) jump(link.dataset.target);
  else if (link.dataset.external) openExternal(link.dataset.external);
});

// Clicking the left or right part of the book turns the page.
ui.book.addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (tab) { closePanels(); return leap(Number(tab.dataset.page)); }
  if (panelOpen()) return closePanels();
  if (String(getSelection())) return;
  const box = ui.book.getBoundingClientRect();
  const x = (event.clientX - box.left) / box.width;
  if (x < (config.settings.twoPages ? 0.5 : 0.33)) prev(); else next();
});
$('#desk').addEventListener('click', (event) => { if (event.target.id === 'desk') closePanels(); });
$('#viewer-image').addEventListener('load', fitPicture);
addEventListener('resize', () => { if (viewerOpen()) fitPicture(); });
$('#viewer').addEventListener('click', (event) => {
  const button = event.target.closest('.viewer-step');
  if (button) showPicture(Number(button.dataset.step));
  else if (event.target.id !== 'viewer-image') closeViewer();
});

addEventListener('keydown', (event) => {
  if (event.key === 'F11') {
    event.preventDefault();
    return setFullscreen(!state.fullscreen);
  }
  if (document.querySelector('dialog[open]')) return;   // a dialog handles Esc itself
  if (event.target === ui.gotoInput) return;            // typing a page number
  if (event.key === 'F1' || (event.key === '?' && document.activeElement?.localName !== 'input')) {
    event.preventDefault();
    return showHelp();
  }
  if (viewerOpen()) {
    const moves = {
      ArrowRight: 1, ArrowDown: 1, PageDown: 1, ' ': event.shiftKey ? -1 : 1,
      ArrowLeft: -1, ArrowUp: -1, PageUp: -1,
    };
    if (event.key in moves) showPicture(moves[event.key]);
    else if (['Escape', 'i', 'I'].includes(event.key)) closeViewer();
    else return;
    event.preventDefault();
    return;
  }
  if (event.key === 'Escape') {
    if (panelOpen()) return closePanels();
    if (state.fullscreen) return setFullscreen(false);
    return;
  }
  if (!state.reading && event.key === '/' && !ui.shelfFilter.hidden && document.activeElement !== ui.shelfFilter) {
    event.preventDefault();
    ui.shelfFilter.focus();
    return;
  }
  if (!state.reading || event.ctrlKey || event.metaKey || event.altKey) return;
  const actions = {
    ArrowRight: next, ArrowDown: next, PageDown: next,
    ArrowLeft: prev, ArrowUp: prev, PageUp: prev,
    ' ': event.shiftKey ? prev : next,
    Home: () => goTo(-1), End: () => goTo(state.total),
    t: toggleToc, T: toggleToc,
    b: toggleBookmark, B: toggleBookmark,
    m: toggleMarks, M: toggleMarks,
    Backspace: goBack,
    l: showLibrary, L: showLibrary,
    i: () => openViewer(), I: () => openViewer(),
    '+': () => adjustTypography('scale', 0.1), '=': () => adjustTypography('scale', 0.1),
    '-': () => adjustTypography('scale', -0.1),
  };
  if (/^[0-9]$/.test(event.key)) {
    event.preventDefault();
    return openGoto(event.key);
  }
  if (actions[event.key]) {
    event.preventDefault();
    actions[event.key]();
  }
});

// The toolbar stays out of sight until the mouse touches the top edge.
addEventListener('mousemove', (event) => {
  if (state.reading && event.clientY <= 6) ui.bar.classList.add('show');
});
ui.bar.addEventListener('mouseleave', () => {
  if (ui.typePanel.hidden) ui.bar.classList.remove('show');
});

let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => relayout(), 120);
  // The window manager can also change full screen; keep the button honest.
  appWindow.isFullscreen().then((on) => { state.fullscreen = on; updateBarLabels(); updateClock(); }).catch(() => {});
});
// Extra font subsets (accents, Greek…) load lazily and change line breaks.
document.fonts.addEventListener('loadingdone', () => relayout());

tauri.webview.getCurrentWebview().onDragDropEvent(({ payload }) => {
  document.body.classList.toggle('dragging', payload.type === 'enter' || payload.type === 'over');
  if (payload.type !== 'drop') return;
  const path = payload.paths.find((p) => /\.epub$/i.test(p));
  if (path) openPath(path);
  else if (payload.paths.length) setStatus('Only EPUB files can be opened.', 5000);
});

async function start() {
  await Promise.all([loadConfig('settings'), loadConfig('library')]);
  delete config.settings.fullscreen;   // stored by an earlier version; no longer remembered
  updateBarLabels();
  showLibrary();
}

start();
