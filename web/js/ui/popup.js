// 候補の一覧 (入力補完と、枠をクリックして選ぶ一覧)。

import {paramsOf, tokensOf} from '../core/binding.js';
import {composing, editor, el} from './dom.js';
import {app} from './session.js';

// ---- 入力補完: 候補の表示と操作 ----

export const ac = {box: el('div', {id: 'ac', hidden: true}), head: el('div', {className: 'ac-head'}),
            body: el('div', {className: 'ac-body'}), input: null, items: [], index: -1, quiet: false, pick: null};

ac.box.append(ac.head, ac.body);

export const providers = new WeakMap();

document.body.append(ac.box);

ac.box.onmousedown = e => {
  if (e.target === ac.pick?.search) return;   // 検索欄はそのままクリックできるようにする
  e.preventDefault();   // 入力欄のフォーカスを保つ
  const row = e.target.closest('[data-i]');
  if (row) (ac.pick ? pickAccept : acAccept)(ac.items[+row.dataset.i]);
};

editor.addEventListener('scroll', () => acClose());

addEventListener('resize', () => acClose());

// 幅が狭いとページ全体がスクロールする。一覧は画面に固定しているので、基準の部品に付いていかせる
// (部品が画面の外へ出たら閉じる)
addEventListener('scroll', () => {
  if (ac.box.hidden || !ac.input) return;
  const anchor = (ac.pick && ac.pick.anchorOf(ac.pick.n)) || ac.input;
  const field = anchor.getBoundingClientRect();
  if (field.bottom < 0 || field.top > innerHeight) acClose();
  else acPlace(anchor);
}, {passive: true});

export function complete(input, provider, {onFocus = false} = {}) {
  providers.set(input, provider);
  const update = () => acUpdate(input);
  input.addEventListener('input', update);
  input.addEventListener('click', update);
  if (onFocus) input.addEventListener('focus', update);
  input.addEventListener('blur', () => { if (!ac.pick) acClose(); });   // 枠から開いた一覧は検索欄が持つ
  input.addEventListener('keydown', acKey);
}

export function acClose() {
  ac.box.hidden = true;
  ac.input = null;
  ac.pick = null;
  ac.head.replaceChildren();
}

// 入力欄に打っているときの候補
export function acUpdate(input) {
  if (ac.quiet) { ac.quiet = false; return acClose(); }
  const context = providers.get(input)(input.value, input.selectionEnd);
  if (!context || !(context.items.length || context.sig)) return acClose();
  for (const item of context.items)
    item.exact = input.value.slice(item.from, item.to) === item.insert && !item.space && !item.keep;
  ac.head.replaceChildren();
  Object.assign(ac, {input, pick: null, items: context.items, index: context.query && context.items.length ? 0 : -1});
  acRender(context, input);
}

export function acRender(context, anchor) {
  const parts = [];
  if (context.sig) {
    const {name, params, index, title} = context.sig;
    parts.push(el('div', {className: 'ac-sig'}, el('b', {textContent: name}),
      ...params.map((label, i) => el('span', {className: i === index ? 'on' : '', textContent: label})),
      el('em', {textContent: params.length ? title : `${title} (引数なし)`})));
  }
  if (ac.items.length) {
    parts.push(el('div', {className: 'ac-list'}, ...ac.items.map((item, i) => {
      const row = el('div', {className: 'ac-row'},
        el('span', {className: 'mark', textContent: item.mark || ''}),
        el('code', {textContent: item.label}, ...(item.alias?.length ? [el('small', {textContent: item.alias.join(' ')})] : [])),
        el('i', {textContent: item.desc || '', title: item.desc || ''}));
      row.dataset.i = i;
      return row;
    })), el('div', {className: 'ac-foot', textContent: '↑↓ 選択 · Enter / Tab 確定 · Esc 閉じる'}));
  } else if (ac.pick) {
    parts.push(el('div', {className: 'ac-foot', textContent: '当てはまる候補がありません'}));
  }
  ac.body.replaceChildren(...parts);
  ac.box.hidden = false;
  acPlace(anchor);
  acMark();   // 大きさが決まってから、選択中の行までスクロールする
}

// パネルの幅いっぱいに、基準の部品のすぐ下 (入らなければ上) へ出す
export function acPlace(anchor) {
  const field = anchor.getBoundingClientRect(), host = editor.getBoundingClientRect();
  const below = innerHeight - field.bottom - 12, above = field.top - 12;
  const under = below >= 220 || below >= above;
  Object.assign(ac.box.style, {
    left: host.left + 10 + 'px', width: host.width - 20 + 'px', maxHeight: Math.min(380, under ? below : above) + 'px',
    top: under ? field.bottom + 4 + 'px' : 'auto', bottom: under ? 'auto' : innerHeight - field.top + 4 + 'px',
  });
}

// ---- 枠や部品をクリックして選ぶ ----
// バインディングの n 番目 (0 = 動作、1 以降 = 引数) を選び直す。入力欄には触れず、
// 一覧の中の検索欄で絞り込んで、選んだらその部分だけを置き換える。
//   anchorOf(n): n 番目を表す部品 (一覧を出す位置と、選んだあとのフォーカス先)
export function pickToken(n, input = app.edit.input, anchorOf = () => input) {
  // 手前の引数がまだ無いときは、先にそれを選ぶ (選んだ値は末尾に足すので、n 番目には入らない)
  n = Math.min(n, tokensOf(input.value).length);
  const token = tokensOf(input.value)[n];
  const end = input.value.trimEnd().length;
  const search = el('input', {className: 'ac-search', placeholder: '名前や説明で絞り込む (例: tab、vol、かな)',
                              spellcheck: false, autocomplete: 'off'});
  ac.head.replaceChildren(search);
  Object.assign(ac, {input, pick: {
    n, search, anchorOf, span: token || {from: end, to: input.value.length},
    lead: token || !end ? '' : ' ',   // 引数を足すときは空白で区切る
  }});
  search.oninput = pickRefresh;
  search.onkeydown = pickKey;
  search.onblur = () => { if (ac.pick?.search === search) acClose(); };
  pickRefresh();
  search.focus();
}

export function pickRefresh() {
  const {input, pick} = ac;
  const {span, lead, search} = pick;
  const query = search.value;
  const base = span.from + lead.length;
  const virtual = input.value.slice(0, span.from) + lead + query + input.value.slice(span.to);
  const context = providers.get(input)(virtual, base + query.length) || {query, items: []};
  // LC( のように括弧の中を選んでいるときは、外側 (LC() を残して中だけ差し替える
  for (const item of context.items) item.prefix = query.slice(0, Math.max(0, item.from - base));
  const now = input.value.slice(span.from, span.to);
  const current = query ? -1 : context.items.findIndex(item => item.insert === now);
  ac.items = context.items;
  ac.index = current >= 0 ? current : query && context.items.length ? 0 : -1;
  acRender(context, pick.anchorOf(pick.n) || input);
}

export function pickAccept(item) {
  const {input, pick} = ac;
  const {span, lead, n, anchorOf} = pick;
  if (item.keep) {   // LC( などは、続けて中のキーを選ぶ
    pick.search.value = item.prefix + item.insert;
    return pickRefresh();
  }
  const text = input.value;
  // 動作ごと入れ替える候補 (&kp TAB など) は、後ろの引数も含めて置き換える
  const whole = n === 0 && item.insert.includes(' ');
  input.value = text.slice(0, span.from) + lead + item.prefix + item.insert + ')'.repeat(item.close || 0)
    + (whole ? '' : text.slice(span.to));
  if (n === 0 && !whole) {   // 動作を変えたら、引数の数を新しい動作に合わせる
    const tokens = tokensOf(input.value);
    const params = paramsOf(tokens[0].text.slice(1));
    if (params && tokens.length - 1 > params.length) input.value = input.value.slice(0, tokens[params.length].to);
  }
  acClose();
  ac.quiet = true;
  input.dispatchEvent(new Event('input', {bubbles: true}));
  ac.quiet = false;
  // まだ決まっていない引数があれば、続けて選ぶ
  if (item.space) {
    const tokens = tokensOf(input.value);
    const count = (paramsOf(tokens[0].text.slice(1)) || []).length;
    for (let i = 1; i <= count; i++) if (!tokens[i]) return pickToken(i, input, anchorOf);
  }
  anchorOf(n)?.focus?.();
}

export function pickKey(e) {
  const item = ac.items[ac.index];
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && ac.items.length) {
    const step = e.key === 'ArrowDown' ? 1 : -1;
    ac.index = (Math.max(ac.index, step > 0 ? -1 : 0) + step + ac.items.length) % ac.items.length;
    acMark();
  } else if ((e.key === 'Enter' || e.key === 'Tab') && !composing(e)) {
    if (item) pickAccept(item);
  } else if (e.key === 'Escape') {
    const {n, anchorOf} = ac.pick;
    acClose();
    anchorOf(n)?.focus?.();
  } else return;
  e.preventDefault();
  e.stopPropagation();
}

export function acMark() {
  ac.box.querySelectorAll('.ac-row').forEach((row, i) => {
    row.classList.toggle('on', i === ac.index);
    if (i === ac.index) row.scrollIntoView({block: 'nearest'});
  });
}

export function acAccept(item) {
  const input = ac.input, text = input.value;
  let insert = item.insert, to = item.to;
  if (item.close) {   // 開いたままの括弧を閉じる
    const have = text.slice(to).match(/^\)*/)[0].length;
    to += have;
    insert += ')'.repeat(Math.max(item.close, have));
  }
  if (item.space) {   // 続けて次の引数を入力できるようにする
    if (/^[ \t]/.test(text.slice(to))) to++;
    insert += ' ';
  }
  input.value = text.slice(0, item.from) + insert + text.slice(to);
  input.setSelectionRange(item.from + insert.length, item.from + insert.length);
  ac.quiet = !(item.space || item.keep);
  input.dispatchEvent(new Event('input', {bubbles: true}));
  ac.quiet = false;
  item.then?.();
}

export function acKey(e) {
  const open = !ac.box.hidden && ac.input === e.target;
  if (!open) {
    if (e.key === 'ArrowDown' && e.target.tagName === 'INPUT') { e.preventDefault(); acUpdate(e.target); }
    return;
  }
  const item = ac.items[ac.index];
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && ac.items.length) {
    const step = e.key === 'ArrowDown' ? 1 : -1;
    ac.index = (Math.max(ac.index, step > 0 ? -1 : 0) + step + ac.items.length) % ac.items.length;
    acMark();
  } else if ((e.key === 'Enter' || e.key === 'Tab') && item && !item.exact && !composing(e)) {
    acAccept(item);
  } else if (e.key === 'Escape') {
    acClose();
  } else {
    if ((e.key === 'Enter' || e.key === 'Tab') && !composing(e)) acClose();   // そのまま保存・移動させる
    return;
  }
  e.preventDefault();
  e.stopPropagation();
}
