// 画面の本体: 図の操作、編集フォーム、候補の一覧、保存、自動更新。

import {BEHAVIORS, cellsFor, COMPATIBLES, ENUMS, FIELD_SHAPE, FIELD_TYPES, isCells, KEY_ROWS, KINDS, MACRO_SHORT, NODE_PROPS, PARAM_LABEL, PROPS, REQUIRED, TEMPLATES, TITLES} from '../core/zmk.js';
import {countUsage, setState, state} from '../core/store.js';
import {bindingList, defAct, definedNode, kindOf, paramsOf, slotRoles, tokensOf} from '../core/binding.js';
import {bindingContext, layerRows, rank} from '../core/complete.js';
import {$, browser, editor, el, errorEl, fit, icon, info, layerGroups, layerOf, list, map, numberIn, statusEl} from './dom.js';
import {baseCap, keyChips, slotValue, viz, vizOf} from './viz.js';
import {drawBoard} from './board.js';

export let version = null;

export let boot = null;           // サーバーの起動 ID。変わったらツールが更新されたので読み込み直す

export let edit = null;           // 編集中の対象 (キー or ノード)

export let activeLayer = 0;

export let activeTab = 'combos';

export const comboRows = () => activeTab === 'combos' ? list.children : [];

export const compatibleNow = () => edit?.rows?.find(row => row.name.value.trim() === 'compatible')?.value.value || '';

// いま編集しているノードで使えるプロパティ (種類が分からなければ null)
export function knownProps(section) {
  if (PROPS[section]) return PROPS[section];
  const compatible = compatibleNow();
  const kind = Object.keys(PROPS).find(key => compatible.includes('behavior-' + key));
  return kind ? PROPS[kind] : null;
}

export function propNameContext(section, row, text) {
  const taken = edit.rows.filter(r => r !== row).map(r => r.name.value.trim());
  const list = (knownProps(section) || NODE_PROPS).filter(([name]) => !taken.includes(name))
    .map(([name, value, desc]) => ({names: [name], desc, value}));
  const items = rank(list, text.trim()).map(hit => ({
    label: hit.name, desc: hit.row.desc, alias: [], insert: hit.name, from: 0, to: text.length,
    then: () => {
      // 値が空なら既定値を入れて、すぐ書き換えられるよう中身を選択する
      if (row.value.value || !hit.row.value) return;
      row.value.value = hit.row.value;
      row.value.dispatchEvent(new Event('input', {bubbles: true}));
      row.value.focus();
      const wrapped = /^[<"][^]*[>"]$/.test(hit.row.value);
      row.value.setSelectionRange(wrapped ? 1 : 0, hit.row.value.length - (wrapped ? 1 : 0));
    },
  }));
  return {query: text.trim(), items};
}

export function propValueContext(section, row, text, caret) {
  const name = row.name.value.trim();
  const compatible = compatibleNow();
  if (name === 'bindings' || name === 'sensor-bindings') {
    return bindingContext(text, caret, {
      multi: true, macro: section === 'macros', smart: section !== 'behaviors',
      bare: section === 'behaviors' && /hold-tap|sticky-key/.test(compatible),
    });
  }
  // 値全体を置き換えるもの
  const whole = {flavor: ENUMS.flavor, compatible: COMPATIBLES[section], '#binding-cells': ENUMS.cells,
                 '#sensor-binding-cells': ENUMS.cells}[name];
  // 空白区切りで並べるもの
  const words = {layers: layerRows, 'if-layers': layerRows, 'then-layer': layerRows, mods: () => ENUMS.mods,
                 'keep-mods': () => ENUMS.mods, 'continue-list': () => KEY_ROWS.filter(r => r.group !== 'fn')}[name];
  if (!whole && !words) return null;
  const before = text.slice(0, caret);
  const from = whole ? 0 : before.search(/[^\s<>,()|]*$/);
  const to = whole ? text.length : caret + text.slice(caret).search(/\W|$/);
  const query = (whole ? text : before.slice(from)).replace(/[<>"]/g, '').trim();
  const items = rank(whole || words(), query).map(hit => ({...shownAs(hit), from, to}));
  return {query, items};
}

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

  // パネルの幅いっぱいに、基準の部品のすぐ下 (入らなければ上) へ出す
  const field = anchor.getBoundingClientRect(), host = editor.getBoundingClientRect();
  const below = innerHeight - field.bottom - 12, above = field.top - 12;
  const under = below >= 220 || below >= above;
  Object.assign(ac.box.style, {
    left: host.left + 10 + 'px', width: host.width - 20 + 'px', maxHeight: Math.min(380, under ? below : above) + 'px',
    top: under ? field.bottom + 4 + 'px' : 'auto', bottom: under ? 'auto' : innerHeight - field.top + 4 + 'px',
  });
  acMark();   // 大きさが決まってから、選択中の行までスクロールする
}

// ---- 枠や部品をクリックして選ぶ ----
// バインディングの n 番目 (0 = 動作、1 以降 = 引数) を選び直す。入力欄には触れず、
// 一覧の中の検索欄で絞り込んで、選んだらその部分だけを置き換える。
//   anchorOf(n): n 番目を表す部品 (一覧を出す位置と、選んだあとのフォーカス先)
export function pickToken(n, input = edit.input, anchorOf = () => input) {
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
  } else if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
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
  } else if ((e.key === 'Enter' || e.key === 'Tab') && item && !item.exact && !e.isComposing) {
    acAccept(item);
  } else if (e.key === 'Escape') {
    acClose();
  } else {
    if (e.key === 'Enter' || e.key === 'Tab') acClose();   // そのまま保存・移動させる
    return;
  }
  e.preventDefault();
  e.stopPropagation();
}

// ---- ホバー: 詳細表示とハイライト ----

export function highlight(indexes, dim) {
  clear();
  map.classList.toggle('dim', !!dim && indexes.length > 0 && !edit);
  if (indexes.length) list.classList.toggle('filtered', activeTab === 'combos');
  const layer = layerGroups()[activeLayer];
  for (const i of indexes) {
    comboRows()[i]?.classList.add('hl');
    const box = layer?.querySelector('g.combopos-' + i);
    if (!box) continue;
    box.classList.add('hl');
    for (const p of state.combos[i].positions) layer.querySelector('g.keypos-' + p)?.classList.add('hl');
  }
}

export function clear() {
  map.classList.remove('dim');
  list.classList.remove('filtered');
  for (const node of document.querySelectorAll('.hl')) node.classList.remove('hl');
}

export function showInfo(...content) {
  info.replaceChildren(...(content.length ? content : [el('span', {className: 'hint', textContent:
    state.editable ? 'キーやコンボにカーソルを合わせると詳細を表示します。クリックで編集できます。'
                   : 'キーやコンボにカーソルを合わせると詳細を表示します。'})]));
}

// カーソルの下のキーに印を付ける
export function hot(key) {
  map.querySelector('g.key.hot')?.classList.remove('hot');
  key?.classList.add('hot');
}

export const comboOut = combo => combo.raw ? viz(combo.raw) : el('span', {className: 'out', textContent: combo.label});

export const comboInfo = i => keyChips(state.combos[i].positions, comboOut(state.combos[i]));

map.addEventListener('mouseover', e => {
  const combo = e.target.closest('g.combo');
  const key = e.target.closest('g.key');
  if (combo) {
    const i = numberIn(combo, 'combopos');
    showInfo(el('span', {className: 'chip', textContent: 'コンボ'}), comboInfo(i),
             el('code', {textContent: state.combos[i].raw}));
    hot(null);
    if (!edit) highlight([i], true);
  } else if (key) {
    const pos = numberIn(key, 'keypos');
    const layer = layerOf(key);
    hot(key);
    const related = state.combos.flatMap((c, i) =>
      c.positions.includes(pos) && layer.querySelector('g.combopos-' + i) ? [i] : []);
    const binding = state.bindings?.[activeLayer]?.[pos];
    showInfo(baseCap(pos),
             el('span', {className: 'meta', textContent: `位置 ${pos}`}),
             ...(binding ? [viz(binding), el('code', {textContent: binding}),
                            el('span', {className: 'chip', textContent: KINDS[kindOf(binding)]})] : []),
             ...related.flatMap(i => [el('span', {className: 'chip', textContent: 'コンボ'}), comboInfo(i)]));
    if (!edit) highlight(related, false);
  } else {
    hot(null);
    showInfo();
    if (!edit) clear();
  }
});

map.addEventListener('mouseleave', () => { hot(null); showInfo(); if (!edit) clear(); });

// ---- クリック: レイヤー移動と編集 ----

map.addEventListener('mousedown', e => { if (e.shiftKey) e.preventDefault(); });   // 文字が選択されないように

map.addEventListener('click', e => {
  const link = e.target.closest('a');
  if (link) {  // 長押しで出るレイヤー名をクリック → そのレイヤーへ
    e.preventDefault();
    const target = state.layers.indexOf(decodeURIComponent(link.getAttribute('href').slice(1)));
    if (target >= 0 && !edit?.picking) return go(() => { if (edit) closeEditor(); showLayer(target); });
  }
  if (!state.editable) return;
  const combo = e.target.closest('g.combo');
  const key = e.target.closest('g.key');
  if (e.shiftKey && key && !edit?.picking) {
    // Shift + クリック: そのキーを含むコンボの設定に入る (編集中のキーがあれば、それも組み合わせに入れる)
    if (edit?.type === 'node' && edit.section === 'combos') edit.picking = true;
    else {
      const pos = numberIn(key, 'keypos');
      const seed = edit?.type === 'key' && edit.layer === activeLayer && edit.pos !== pos ? [edit.pos] : [];
      return go(() => { openNode('combos', -1); setPositions([...seed, pos].sort((a, b) => a - b)); });
    }
  }
  if (edit?.picking) {
    // キー複数選択モード: キーのクリックでコンボの組み合わせに追加・解除する
    if (!key) return;
    const pos = numberIn(key, 'keypos');
    const now = positions();
    setPositions(now.includes(pos) ? now.filter(p => p !== pos) : [...now, pos].sort((a, b) => a - b));
  } else if (combo) {
    // 選択は常に 1 つ。選択中のものをもう一度クリックすると選択を外す
    const index = numberIn(combo, 'combopos');
    const same = edit?.section === 'combos' && edit.index === index;
    go(() => same ? closeEditor() : openNode('combos', index));
  } else if (key) {
    const pos = numberIn(key, 'keypos');
    const same = edit?.type === 'key' && edit.layer === activeLayer && edit.pos === pos;
    go(() => same ? closeEditor() : openKey(activeLayer, pos));
  }
});

$('pick-done').onclick = () => { edit.picking = false; paint(); };

export function startEditor(title) {
  clear();
  acClose();
  edit.message = el('div', {className: 'alert'});
  editor.replaceChildren(el('div', {className: 'title'}, title, el('span', {className: 'tools'},
    el('button', {type: 'button', className: 'icon', title: '閉じる (Esc)', onclick: () => go(closeEditor)}, icon('close')))));
  editor.hidden = false;
  editor.tabIndex = -1;
  browser.hidden = true;
  editor.scrollTop = 0;
  editor.onkeydown = e => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !e.isComposing) save();
    if (e.key === 'Escape') go(closeEditor);
  };
  editor.oninput = editor.onclick = markDirty;
}

export function finishEditor(...extraButtons) {
  edit.saveButton = el('button', {className: 'primary', textContent: '保存', onclick: save});
  editor.append(el('div', {className: 'buttons'}, edit.saveButton, ...extraButtons), edit.message);
  edit.clean = snapshot();   // 開いた時点の内容。これと違えば未保存の変更がある
  paint();
}

// ---- 未保存の変更 ----
export function snapshot() {
  if (edit.type === 'key') return edit.input.value.trim().replace(/\s+/g, ' ');
  const fresh = edit.section === 'combos' && edit.index < 0;   // 作りかけのコンボは、キーを選んだだけなら黙って閉じてよい
  return JSON.stringify([edit.name.value, edit.label.value,
    edit.rows.filter(row => row.name.value.trim() && !row.skip && !(fresh && row.name.value.trim() === 'key-positions'))
      .map(row => [row.name.value.trim(), row.value.value.trim()])]);
}

export const isDirty = () => !!edit && edit.clean !== undefined && snapshot() !== edit.clean;

export function markDirty() {
  edit?.saveButton?.classList.toggle('dirty', isDirty());
  if (edit?.revert) edit.revert.disabled = !isDirty();   // 変更があるときだけ押せる
}

// 編集画面を閉じたり入れ替えたりする前に呼ぶ。続けてよければ true
export async function leave() {
  if (!isDirty()) return true;
  acClose();
  const target = edit;
  const answer = await choiceBox('変更を保存しますか？',
    [el('div', {className: 'hint', textContent: 'まだ保存していない変更があります。'})],
    [['保存する', 'save', 'primary'], ['保存しない', 'discard'], ['キャンセル', null]]);
  if (answer === 'discard') return true;
  if (answer !== 'save' || edit !== target) return false;
  return save();   // 保存に失敗したら (書式エラーなど) 画面に残る
}

export const go = async action => { if (await leave()) action(); };

// 選択肢つきのポップアップ。押したボタンの値を返す (Esc / 外側をクリック → null)
export function choiceBox(title, content, buttons) {
  return new Promise(resolve => {
    const done = answer => { shade.remove(); resolve(answer); };
    const made = buttons.map(([label, value, className = '']) => el('button', {className, textContent: label, onclick: () => done(value)}));
    const shade = el('div', {className: 'shade', onclick: e => { if (e.target === shade) done(null); }},
      el('div', {className: 'dialog', role: 'dialog'}, el('div', {className: 'title', textContent: title}), ...content,
        el('div', {className: 'buttons'}, ...made)));
    shade.onkeydown = e => {
      e.stopPropagation();
      if (e.key === 'Escape') done(null);
    };
    document.body.append(shade);
    made[0].focus();
  });
}

export const confirmBox = (title, ...content) => choiceBox(title, content, [['OK', true, 'primary'], ['キャンセル', false]]);

// キーの動作を、クリックして変えられる枠として描く
export function drawSlots() {
  const text = edit.input.value;
  const tokens = tokensOf(text);
  const head = tokens[0]?.text || '';
  const name = head.startsWith('&') ? head.slice(1) : '';
  let params = (name && paramsOf(name)) || [];
  if (name === 'bt' && tokens[1] && !/^BT_(SEL|DISC)$/.test(tokens[1].text)) params = ['bt'];
  const roles = slotRoles(name);
  const defined = definedNode(name);
  const about = BEHAVIORS[name] ? `${BEHAVIORS[name][0]} · ${BEHAVIORS[name][1]}`
    : defined ? defined.note || 'このキーマップで定義した動作' : name ? '知らない動作です' : '';
  const slot = (n, label, ...content) => el('button', {type: 'button', className: 'slot',
    onclick: () => pickToken(n, edit.input, i => edit.slots.children[i])},
    label, el('span', {className: 'val'}, ...content));
  const rows = [slot(0, el('em', {textContent: '動作'}),
    head ? el('code', {textContent: head}) : el('span', {className: 'ghost', textContent: '未設定'}),
    el('span', {className: 'desc', textContent: about.split('\n')[0], title: about}))];   // 長い説明は 1 行目だけ (全文はツールチップ)
  params.forEach((type, i) => {
    const role = roles[i];
    const label = role ? el('em', {}, el('span', {}, icon(role[0]), role[1]), el('small', {textContent: PARAM_LABEL[type] || ''}))
      : el('em', {textContent: PARAM_LABEL[type] || `引数 ${i + 1}`});
    rows.push(slot(i + 1, label, slotValue(type, tokens[i + 1]?.text)));
  });
  // マクロなど中身のある動作は、実際に何が押されるかも出す
  const plain = roles.length && bindingList(defined?.props.bindings || '').every(part => !definedNode(part.slice(1)));
  if (defined && !plain && tokens.length > params.length)
    rows.push(el('div', {className: 'effect'}, el('em', {textContent: '押すと'}), viz(text)));
  edit.slots.replaceChildren(...rows);
}

// ---- キーの動作のコピーとペースト ----
export let clip = localStorage.getItem('clip') || '';   // コピーしたバインディング (ページを開き直しても残す)

export function copyKey() {
  clip = edit.input.value.trim().replace(/\s+/g, ' ');
  localStorage.setItem('clip', clip);
  navigator.clipboard?.writeText(clip).catch(() => {});
  edit.paste.disabled = !clip;
  edit.paste.title = pasteTitle();
  notice('コピーしました');
}

export const pasteTitle = () => clip ? `ペースト: ${clip}` : 'ペースト (まだ何もコピーしていません)';

export async function pasteKey() {
  if (!clip) return;
  const target = edit;
  acClose();
  const row = (label, binding) => el('div', {className: 'effect'}, el('em', {textContent: label}),
    el('div', {}, viz(binding), el('div', {className: 'meta', textContent: binding})));
  const yes = await confirmBox('このキーにペーストしますか？',
    el('div', {className: 'keys'}, baseCap(target.pos),
      el('span', {className: 'meta', textContent: `${state.layers[target.layer]} レイヤー · 位置 ${target.pos}`})),
    row('いまの動作', state.bindings[target.layer][target.pos]), row('ペースト後', clip));
  if (!yes || edit !== target) return target.input?.focus();
  edit.input.value = clip;
  edit.input.dispatchEvent(new Event('input', {bubbles: true}));
  acClose();
  markDirty();
  edit.slots.firstChild.focus();
  notice('ペーストしました。「保存」を押すと反映されます');
}

export function openKey(layer, pos) {
  edit = {type: 'key', layer, pos, version};
  startEditor(`キーを編集`);
  edit.input = el('input', {value: state.bindings[layer][pos], spellcheck: false, autocomplete: 'off'});
  complete(edit.input, (text, caret) => bindingContext(text, caret, {smart: true}));
  edit.paste = el('button', {type: 'button', className: 'icon', title: pasteTitle(), disabled: !clip, onclick: pasteKey}, icon('paste'));
  editor.querySelector('.tools').prepend(
    el('button', {type: 'button', className: 'icon', title: 'このキーの動作をコピー', onclick: copyKey}, icon('copy')), edit.paste);
  edit.slots = el('div', {className: 'slots'});
  edit.input.addEventListener('input', drawSlots);
  drawSlots();
  const set = binding => () => {
    edit.input.value = binding;
    edit.input.dispatchEvent(new Event('input', {bubbles: true}));
    acClose();
  };
  editor.append(
    el('div', {className: 'keys'}, baseCap(pos),
      el('span', {className: 'meta', textContent: `${state.layers[layer]} レイヤー · 位置 ${pos}`})),
    edit.slots,
    el('details', {className: 'acc', open: localStorage.getItem('raw') === 'open',
                   ontoggle: e => localStorage.setItem('raw', e.target.open ? 'open' : 'closed')},
      el('summary', {textContent: 'バインディングを文字で直接入力'}),
      el('div', {className: 'acc-body'}, edit.input,
        el('div', {className: 'hint', textContent: 'tab や vol のようにキー名を打つと候補が出ます。Enter で保存。'}))));
  // 元に戻す: まだ保存していない変更を捨てて、保存されている内容に戻す
  edit.revert = el('button', {textContent: '元に戻す', title: '保存していない変更を取り消す', disabled: true,
                              style: 'margin-left:auto', onclick: () => { set(state.bindings[layer][pos])(); edit.slots.firstChild.focus(); }});
  finishEditor(edit.revert);
  edit.slots.firstChild.focus();   // 入力欄ではなく「動作」の枠にフォーカスを置く
}

export function fieldInfo(section, name, value) {
  const known = (knownProps(section) || NODE_PROPS).find(([n]) => n === name);
  let type = FIELD_TYPES[name];
  if (type === 'positions' && section !== 'combos') type = 'numbers';
  if (isCells(name) && cellsFor(compatibleNow()) !== undefined) type = 'hidden';
  if (!type && known) type = known[1] === '' ? 'flag' : /^<\d+>$/.test(known[1]) ? 'number' : 'raw';
  if (!type) type = /^<\s*\d+\s*>$/.test(value) ? 'number' : 'raw';
  if (value && FIELD_SHAPE[type] && !FIELD_SHAPE[type].test(value)) type = 'raw';
  return {type, desc: (known?.[2] || '').replace(' (フラグ)', ''), fallback: known?.[1] || ''};
}

// 種類を変えたら、引数の数 (#binding-cells) もそれに合わせる
export function syncCells() {
  const compatible = compatibleNow();
  const cells = cellsFor(compatible);
  if (cells === undefined) return;
  const want = compatible.includes('sensor-rotate') ? '#sensor-binding-cells' : '#binding-cells';
  edit.rows = edit.rows.filter(row => !isCells(row.name.value.trim()) || row.name.value.trim() === want);
  const row = edit.rows.find(r => r.name.value.trim() === want) || addProp(want, '');
  row.value.value = `<${cells}>`;
  row.skip = false;
}

// bindings に並べるものの決まり (数が決まっているか、引数なしで書くか、どう書き戻すか)
export function bindingRules(section, name) {
  const compatible = compatibleNow();
  if (name === 'sensor-bindings') return {join: 'cell'};
  if (section === 'combos') return {fixed: ['押すと'], join: 'cell'};
  if (section === 'macros') return {join: 'macro', macro: true};
  if (compatible.includes('hold-tap')) return {fixed: ['長押し', 'タップ'], bare: true};
  if (compatible.includes('mod-morph')) return {fixed: ['そのまま', '修飾と一緒']};
  if (compatible.includes('sensor-rotate')) return {fixed: ['時計回り', '反時計回り'], bare: compatible.includes('-var')};
  if (compatible.includes('sticky-key')) return {fixed: ['動作'], bare: true};
  if (compatible.includes('tap-dance')) return {label: n => `${n + 1} 回`};
  return {};
}

// バインディング 1 つを、クリックで変えられる部品の並びにする
export function tokenChips(input, opts, box) {
  const tokens = tokensOf(input.value);
  const head = tokens[0]?.text || '';
  const name = head.startsWith('&') ? head.slice(1) : '';
  const params = opts.bare ? [] : (name && paramsOf(name)) || [];
  const chip = (n, ...content) => el('button', {type: 'button', className: 'tok', title: 'クリックして選び直す',
    onclick: () => pickToken(n, input, i => box.children[i])}, ...content);
  return [
    chip(0, ...(head ? [el('code', {textContent: head}), ...(MACRO_SHORT[name] ? [el('small', {textContent: MACRO_SHORT[name]})] : [])]
      : [el('span', {className: 'ghost', textContent: '動作を選ぶ'})])),
    ...params.map((type, i) => chip(i + 1, tokens[i + 1]?.text === 'MACRO_PLACEHOLDER'
      ? el('span', {className: 'ghost', textContent: '‹マクロの引数›'}) : slotValue(type, tokens[i + 1]?.text))),
  ];
}

// バインディングの並び。1 行が 1 つのまとまりで、部品をクリックして選ぶ。
// 数が決まっていないもの (マクロなど) は、左のつまみをドラッグして順番を変えられる
export function bindingsControl(row, section, set) {
  const rules = bindingRules(section, row.name.value.trim());
  const opts = {macro: !!rules.macro, bare: !!rules.bare, smart: section !== 'behaviors'};
  let items = row.skip ? [] : bindingList(row.value.value);
  if (rules.fixed && items.length > rules.fixed.length) return null;   // 想定外の形は生の文字列で編集する
  if (rules.fixed) items = rules.fixed.map((_, i) => items[i] || '');
  const list = el('div', {className: 'steps'});
  let dragged = null;
  const write = () => {
    const live = items.map(item => item.trim().replace(/\s+/g, ' ')).filter(Boolean);
    const cells = live.map(item => `<${item}>`);
    set(rules.join === 'cell' ? `<${live.join(' ')}>`
      : rules.join !== 'macro' ? cells.join(', ')
      : live.join(' ').length <= 44 ? `<${live.join(' ')}>` : cells.join(',\n'), !live.length);
  };
  const render = () => {
    list.replaceChildren(...items.map((text, i) => {
      const input = el('input', {value: text, spellcheck: false, autocomplete: 'off', placeholder: opts.bare ? '&kp' : '&kp A'});
      const chips = el('span', {className: 'tokens'});
      const drawChips = () => chips.replaceChildren(...tokenChips(input, opts, chips));
      input.addEventListener('input', () => { items[i] = input.value; drawChips(); write(); });
      complete(input, (value, caret) => bindingContext(value, caret, opts));
      drawChips();
      const label = rules.fixed ? rules.fixed[i] : rules.label ? rules.label(i) : String(i + 1);
      const step = el('div', {className: 'step'});
      const grip = el('span', {className: 'grip', title: 'ドラッグして順番を変える', textContent: '⠿'});
      grip.onmousedown = () => { step.draggable = true; };
      step.ondragstart = e => {
        dragged = i;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', text);
        requestAnimationFrame(() => step.classList.add('dragging'));
      };
      step.ondragend = () => { dragged = null; render(); };
      step.ondragover = e => {
        if (dragged === null || dragged === i) return;
        e.preventDefault();
        const box = step.getBoundingClientRect();
        const after = e.clientY > box.top + box.height / 2;
        step.classList.toggle('drop-after', after);
        step.classList.toggle('drop-before', !after);
      };
      step.ondragleave = () => step.classList.remove('drop-after', 'drop-before');
      step.ondrop = e => {
        if (dragged === null) return;
        e.preventDefault();
        const after = step.classList.contains('drop-after');
        const [moved] = items.splice(dragged, 1);
        const at = i - (dragged < i ? 1 : 0) + (after ? 1 : 0);
        items.splice(at, 0, moved);
        dragged = null;
        render();
        write();
      };
      step.append(
        ...(rules.fixed ? [] : [grip]), el('em', {textContent: label}), chips,
        el('button', {type: 'button', className: 'icon quiet', textContent: '✎', title: '文字で直接入力する',
          onclick: () => { step.classList.toggle('raw'); if (step.classList.contains('raw')) input.focus(); }}),
        ...(rules.fixed ? [] : [el('button', {type: 'button', className: 'icon quiet', textContent: '×', title: 'この行を削除',
          onclick: () => { items.splice(i, 1); render(); write(); }})]),
        input);
      return step;
    }));
  };
  render();
  // マクロは、全体として何がどの順で押されるかも出す
  row.preview = rules.macro ? el('div', {className: 'preview'}) : null;
  return el('div', {}, list,
    ...(rules.fixed ? [] : [el('button', {type: 'button', className: 'more', textContent: '＋ 追加',
      onclick: () => { items.push(''); render(); list.lastChild.querySelector('.tok').click(); }})]),
    ...(row.preview ? [row.preview] : []));
}

// いくつかの中から選んで並べる (レイヤー、修飾キー)。emptyLabel があれば 1 つも選ばなくてよく、
// 先頭に全解除のチェックボックスを出す
export function togglesControl(options, picked, onchange, emptyLabel) {
  const box = el('div', {className: 'toggles'});
  const set = next => {
    picked = options.map(([value]) => value).filter(value => next.includes(value));
    render();
    onchange(picked);
  };
  const render = () => box.replaceChildren(
    // チェックの入った箱。カーソルを載せるとチェックが外れて見え、押すと全部の選択を外す
    ...(emptyLabel ? [el('button', {type: 'button', className: 'clear', disabled: !picked.length,
      title: picked.length ? 'すべての選択を外す' : '', onclick: () => set([])}, el('span', {className: 'box'}, icon('check')))] : []),
    ...options.map(([value, label, title]) => el('button', {
      type: 'button', className: picked.includes(value) ? 'on' : '', title: title || '',
      onclick: () => {
        if (!emptyLabel && picked.includes(value) && picked.length === 1) return;   // 空にできないものは最後の 1 つを残す
        set(picked.includes(value) ? picked.filter(v => v !== value) : [...picked, value]);
      },
    }, label)),
    ...(emptyLabel && !picked.length ? [el('span', {className: 'empty-note', textContent: emptyLabel})] : []));
  render();
  return box;
}

// 一覧から 1 つ選ぶ。少なければ全部並べ、多ければ選んだものだけ見せて、クリックで一覧を開く
//   options: [{value, title, desc}]
export function choiceControl(options, value, onchange) {
  if (!options.some(option => option.value === value)) options = [...options, {value, title: value.replace(/"/g, '') || '未設定'}];
  const many = options.length > 4;
  const box = el('div', {className: 'choices'});
  let open = !many;
  const render = () => {
    box.classList.toggle('folded', many && !open);
    box.replaceChildren(...(open ? options : options.filter(option => option.value === value)).map(option => el('button', {
      type: 'button', className: option.value === value ? 'choice on' : 'choice',
      title: many && !open ? 'クリックして選び直す' : '',
      onclick: () => {
        if (many && !open) { open = true; return render(); }
        const changed = option.value !== value;
        value = option.value;
        open = !many;
        render();
        if (changed) onchange(value);
      },
    }, el('span', {className: 'radio'}), el('b', {textContent: option.title}),
       ...(option.desc ? [el('small', {textContent: option.desc})] : []))));
  };
  render();
  return box;
}

// プロパティ 1 つ分の入力欄。row.value (画面には出さない textarea) に書き戻す。
// row.skip が true のプロパティは保存しない (= 既定値のまま)
export function fieldFor(row, section) {
  const name = row.name.value.trim();
  const value = row.skip ? '' : row.value.value.trim();
  const info = fieldInfo(section, name, value);
  const required = REQUIRED.includes(name);
  let box = null;
  const set = (text, unset = false) => {
    row.value.value = text;
    row.skip = !required && unset;
    box?.classList.toggle('unset', row.skip);
    paint();
    checkProps();
  };
  const drop = () => { edit.rows = edit.rows.filter(r => r !== row); renderFields(); };
  row.preview = null;

  if (info.type === 'positions' || info.type === 'hidden') return null;   // 専用の欄がある / 種類から決まる
  if (row.custom || !name) {
    // 名前から自分で入力するプロパティ
    fit(row.value);
    row.value.oninput = () => { fit(row.value); paint(); checkProps(); };
    row.name.oninput = checkProps;
    row.name.onchange = () => { row.custom = !(knownProps(section) || NODE_PROPS).some(([n]) => n === row.name.value.trim()); renderFields(); };
    return el('div', {className: 'prop'}, row.name, row.value,
      el('button', {type: 'button', className: 'icon', textContent: '×', title: 'このプロパティを削除', onclick: drop}));
  }

  let inline = null, block = null;
  const layerOptions = state.layers.map((layer, i) => [String(i), `${i} ${layer}`]);
  if (info.type === 'number') {
    const input = el('input', {type: 'number', min: 0, value: value.replace(/\D/g, ''),
                               placeholder: required ? '' : '既定'});
    input.oninput = () => input.value === '' && !required ? set('', true) : set(`<${input.value || 0}>`);
    inline = el('span', {className: 'ctl'}, input, name.endsWith('-ms') ? 'ms' : '');
  } else if (info.type === 'flag') {
    const toggle = el('button', {type: 'button', className: row.skip ? 'switch' : 'switch on', title: 'オン / オフ'});
    toggle.onclick = () => { set('', !row.skip); toggle.classList.toggle('on', !row.skip); };
    inline = toggle;
  } else if (info.type === 'enum' || info.type === 'layer') {
    const split = text => { const at = text.indexOf(': '); return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 2)]; };
    const source = {flavor: ENUMS.flavor, compatible: COMPATIBLES[section], '#binding-cells': ENUMS.cells,
                    '#sensor-binding-cells': ENUMS.cells}[name] || [];
    let options = info.type === 'layer' ? layerOptions.map(([v, label]) => ({value: `<${v}>`, title: label}))
      : name === 'compatible' ? source.map(o => ({value: o.names[0], title: split(o.desc)[0], desc: split(o.desc)[1]}))
      : source.map(o => ({value: o.names[0], title: o.names[0].replace(/"/g, ''), desc: o.desc}));
    if (!required) options = [{value: '', title: '指定しない', desc: '既定のまま'}, ...options];
    block = choiceControl(options, info.type === 'layer' && value ? `<${value.replace(/\D/g, '')}>` : value, picked => {
      picked === '' ? set('', true) : set(picked);
      if (name === 'compatible') { syncCells(); renderFields(); }
    });
    if (name === 'compatible') {   // 引数の数は種類から決まるので、呼び出し方として見せる
      const cells = cellsFor(value);
      const call = '&' + (edit.label.value || edit.name.value || 'name') + ['', ' ‹引数1›', ' ‹引数1› ‹引数2›'][cells || 0];
      if (cells !== undefined) block = el('div', {}, block, el('div', {className: 'call'}, 'キーに割り当てるときの書き方', el('code', {textContent: call})));
    }
  } else if (info.type === 'layers') {
    const empty = required ? '' : name === 'layers' ? '未選択 = 全レイヤーで有効' : '未選択';
    block = togglesControl(layerOptions, value.match(/\d+/g) || [], picked => set(`<${picked.join(' ')}>`, !picked.length), empty);
  } else if (info.type === 'mods') {
    const mods = ENUMS.mods.map(mod => [mod.names[0], `${mod.mark} ${mod.desc}`]);
    block = togglesControl(mods, value.match(/MOD_\w+/g) || [], picked => set(`<(${picked.join('|')})>`, !picked.length), '未選択');
  } else if (info.type === 'string' || info.type === 'numbers') {
    const text = el('input', {value: value.slice(1, -1).trim(), spellcheck: false,
                              placeholder: info.type === 'numbers' ? 'キーの位置 (例: 0 1 2)' : '未設定'});
    text.oninput = () => !text.value.trim() ? set('', true)
      : set(info.type === 'string' ? `"${text.value.replace(/"/g, '')}"` : `<${text.value.trim()}>`);
    block = text;
  } else if (info.type === 'bindings') {
    block = bindingsControl(row, section, set);
  }
  if (!inline && !block) {   // 生の文字列で編集する
    fit(row.value);
    row.value.oninput = () => { fit(row.value); set(row.value.value, !row.value.value.trim()); };
    block = row.value;
  }
  box = el('div', {className: row.skip ? 'field unset' : 'field'},
    el('div', {className: 'field-head'}, el('div', {}, el('b', {textContent: info.desc || name}),
      ...(info.desc ? [el('code', {textContent: name})] : [])), ...(inline ? [inline] : [])),
    ...(block ? [block] : []));
  return box;
}

// いまのノードの種類に合わせて入力欄を作り直す
export function renderFields() {
  const section = edit.section;
  acClose();
  // まだ設定していない項目も、入力欄だけ出しておく (何も入れなければ保存しない)
  edit.rows = edit.rows.filter(row => !(row.auto && row.skip));
  const taken = edit.rows.map(row => row.name.value.trim());
  for (const [name] of knownProps(section) || NODE_PROPS) {
    if (taken.includes(name)) continue;
    Object.assign(addProp(name, ''), {auto: true, skip: true});
  }
  const set = [], unset = [];
  for (const row of edit.rows) {
    const later = row.auto && row.skip;
    row.box = fieldFor(row, section);
    if (row.box) (later ? unset : set).push(row.box);
  }
  edit.props.replaceChildren(...set,
    ...(unset.length ? [el('div', {className: 'divider', textContent: 'そのほかの設定 (何も入れなければ既定値のまま)'}), ...unset] : []),
    el('button', {type: 'button', className: 'more', textContent: '＋ 一覧にないプロパティを自分で入力', onclick: () => {
      const row = addProp('', '');
      row.custom = true;
      renderFields();
      row.name.focus();
    }}));
  paint();
  checkProps();
}

export function openNode(section, index) {
  const isNew = index < 0;
  const source = isNew ? null : state.sections[section][index];
  edit = {type: 'node', section, index, version, rows: [], picking: section === 'combos' && isNew};
  startEditor(isNew ? `${TITLES[section]}を追加` : TITLES[section]);
  if (section === 'combos' && !isNew && !layerGroups()[activeLayer]?.querySelector('g.combopos-' + index)) {
    const box = map.querySelector('g.combopos-' + index);
    if (box) showLayer(layerGroups().indexOf(layerOf(box)));
  }

  if (source?.note) editor.append(el('div', {className: 'note-text', textContent: source.note}));
  edit.props = el('div', {className: 'fields'});
  const fill = props => {
    edit.rows = [];
    props.forEach(([name, value]) => addProp(name, value));
    renderFields();
  };
  const template = TEMPLATES[section];
  if (isNew && template.length > 1) {
    editor.append(el('label', {textContent: '種類'}),
      choiceControl(template.map(([title], i) => ({value: String(i), title})), '0', picked => fill(template[+picked][2])));
  }

  // 名前は見出しの中でそのまま書き換える (入力欄を別に並べない)。
  // devicetree のノードには「ノード名」と、&名前 で呼び出すための「ラベル」がある (`pair: pair { … }` の左がラベル)。
  // マクロと Behavior はラベルで呼び出すので見出しにはラベルを出し、ノード名は同じ名前にそろえておく。
  // (もとから別々の名前にしてあるノードは、ラベルだけを変える)
  edit.name = el('input', {value: source?.name || ''});     // 画面には出さない、値の入れ物
  edit.label = el('input', {value: source?.label || ''});
  const withLabel = isNew ? template[0][1] : !!source.label || section === 'macros' || section === 'behaviors';
  const linked = isNew || !source.label || source.label === source.name;
  const shown = el('input', {
    className: 'title-name', value: (withLabel && source?.label) || source?.name || '', placeholder: '名前を入力',
    spellcheck: false, autocomplete: 'off',
    title: withLabel ? '名前を変える (キーに割り当てるときは &名前 と書きます)' : '名前を変える',
  });
  const fitName = () => { shown.size = Math.max(shown.value ? 4 : 9, [...shown.value].length + 1); };
  shown.oninput = () => {
    if (withLabel) edit.label.value = shown.value;
    if (!withLabel || linked) edit.name.value = shown.value;
    fitName();
  };
  fitName();
  editor.querySelector('.tools').before(...(withLabel ? [el('span', {className: 'amp', textContent: '&'})] : []), shown);

  if (section === 'combos') {
    edit.chips = el('div');
    edit.pick = el('button', {onclick: () => { edit.picking = !edit.picking; paint(); }});
    editor.append(el('label', {textContent: '同時に押すキー'}),
                  el('div', {className: 'pickrow'}, edit.chips, edit.pick));
  }
  editor.append(el('label', {textContent: '設定'}), edit.props);
  // 新しいコンボは、いま見ているレイヤーで有効にしておく
  const initial = section === 'combos'
    ? template[0][2].map(([name, value]) => [name, name === 'layers' ? `<${activeLayer}>` : value])
    : template[0][2];
  fill(isNew ? initial : source.props);

  const extra = [];
  if (section === 'keymap') {
    editor.append(el('div', {className: 'hint', textContent:
      'キーの割り当ては図のキーをクリックして編集します。レイヤーを追加・削除しても、' +
      '&mo 3 や layers = <0> のようなレイヤー番号の参照は自動では変わりません。'}));
  }
  if (!isNew) {
    const remove = el('button', {className: 'danger', textContent: '削除'});
    remove.onclick = () => {
      if (remove.dataset.armed) return send({op: 'node-delete', section, index});
      remove.dataset.armed = '1';
      remove.textContent = '本当に削除する';
    };
    extra.push(remove);
  }
  finishEditor(...extra);
  if (isNew) shown.focus();
  else editor.focus();   // 入力欄にはカーソルを置かず、Esc だけ効くようにする
}

// プロパティ 1 つ分の入れ物を足す (画面への反映は renderFields)
export function addProp(name, value) {
  const row = {
    name: el('input', {value: name, placeholder: '名前', spellcheck: false, autocomplete: 'off'}),
    value: el('textarea', {value, spellcheck: false}),
  };
  const section = edit.section;
  complete(row.name, (text, caret) => propNameContext(section, row, text), {onFocus: true});
  complete(row.value, (text, caret) => propValueContext(section, row, text, caret));
  edit.rows.push(row);
  return row;
}

// このノードで使えないプロパティ名 (打ち間違いなど) に印を付ける
export function checkProps() {
  const known = knownProps(edit.section)?.map(([name]) => name);
  for (const row of edit.rows) {
    const name = row.name.value.trim();
    row.box?.classList.toggle('warn', !!known && !!name && !known.includes(name));
  }
  // bindings の内容を図解する (マクロや Hold-Tap は、ほかのプロパティも見て中身を展開する)
  const props = Object.fromEntries(edit.rows.filter(row => !row.skip).map(row => [row.name.value.trim(), row.value.value]));
  const whole = ['macros', 'behaviors'].includes(edit.section);
  for (const row of edit.rows) {
    const name = row.name.value.trim();
    if (!row.preview) continue;
    if (!/^(sensor-)?bindings$/.test(name) || !row.value.value.replace(/[<>,\s]/g, '')) row.preview.replaceChildren();
    else if (whole) row.preview.replaceChildren(vizOf(() => defAct(edit.section, props) || {t: 'ghost', text: ''}));
    else row.preview.replaceChildren(viz(row.value.value));
  }
}

export const positionRow = () => edit.rows.find(row => row.name.value.trim() === 'key-positions');

export const positions = () => (positionRow()?.value.value.match(/\d+/g) || []).map(Number);

export function setPositions(next) {
  const row = positionRow();
  (row || addProp('key-positions', '')).value.value = `<${next.join(' ')}>`;
  if (!row) renderFields();
  paint();
}

export function closeEditor() {
  acClose();
  edit = null;
  editor.hidden = true;
  browser.hidden = false;
  if (activeTab === 'keymap') renderList();   // 表示中のレイヤーの印を付け直す
  paint();
}

// 編集中の対象を図の上に示す
export function paint() {
  markDirty();
  if (edit) map.classList.remove('dim');
  $('combo-open').classList.toggle('on', !!edit?.picking);
  for (const node of map.querySelectorAll('.sel')) node.classList.remove('sel');
  map.classList.toggle('picking', !!edit?.picking);
  $('pickbar').hidden = !edit?.picking;
  if (!edit) return;
  if (edit.type === 'key') {
    layerGroups()[edit.layer]?.querySelector('g.keypos-' + edit.pos)?.classList.add('sel');
  } else if (edit.section === 'combos') {
    const now = positions();
    for (const p of now)
      for (const node of map.querySelectorAll('g.keypos-' + p)) node.classList.add('sel');
    for (const node of map.querySelectorAll('g.combopos-' + edit.index)) node.classList.add('sel');
    edit.chips.replaceChildren(now.length ? keyChips(now) : el('span', {className: 'meta', textContent: '(未選択)'}));
    edit.pick.textContent = edit.picking ? '選択を終了' : now.length ? 'キーを選び直す' : 'キーを選ぶ';
    edit.pick.classList.toggle('primary', edit.picking);
    $('pick-count').textContent = `図のキーをクリックして追加・解除 · ${now.length} 個選択中`;
  }
}

export function save() {
  if (edit.type === 'key')
    return send({op: 'key', layer: edit.layer, pos: edit.pos, binding: edit.input.value});
  return send({
    op: 'node-save', section: edit.section, index: edit.index,
    name: edit.name.value, label: edit.label.value,
    props: edit.rows.filter(row => row.name.value.trim() && !row.skip).map(row => [row.name.value, row.value.value]),
  });
}

export async function send(request) {
  const target = edit;
  let result;
  try {
    result = await (await fetch('/edit', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({...request, version: target.version}),
    })).json();
  } catch {
    result = {error: 'サーバーに接続できません'};
  }
  if (result.error) {
    target.message.textContent = result.error;
    target.message.className = 'alert';
    target.message.style.display = 'block';
    return false;
  }
  // レイヤーを動かしたり足したりしたら、そのレイヤーを表示し続ける
  const added = request.op === 'node-save' && request.index < 0;
  if (request.section === 'keymap') {
    if (request.op === 'node-move') activeLayer = request.index + request.delta;
    if (added) activeLayer = Infinity;
  }
  if (request.op === 'node-delete' || (added && request.section === 'keymap')) {
    closeEditor();
    refresh();
    return true;
  }
  // 保存したあとも、選択していたものの編集画面を開いたままにする
  await refresh();
  if (edit !== target) return true;   // 待っている間に別のものを開いた
  const index = added ? (state.sections?.[request.section] || []).length - 1
    : request.op === 'node-move' ? request.index + request.delta : request.index;
  if (!state.editable) closeEditor();
  else if (request.op === 'key' && state.bindings[target.layer]?.[target.pos] !== undefined) openKey(target.layer, target.pos);
  else if (request.op !== 'key' && state.sections[request.section]?.[index]) openNode(request.section, index);
  else closeEditor();
  if (edit) notice('保存しました');
  return true;
}

export function notice(text) {
  const message = edit.message;
  message.textContent = '✓ ' + text;
  message.className = 'alert ok';
  message.style.display = 'block';
  setTimeout(() => { message.style.display = 'none'; }, 2500);
}

// ---- 描画と自動更新 ----

export function showLayer(index) {
  const groups = layerGroups();
  activeLayer = Math.max(0, Math.min(index, groups.length - 1));
  groups.forEach((group, i) => { group.style.display = i === activeLayer ? '' : 'none'; });
  const group = groups[activeLayer];
  const svg = map.querySelector('svg');
  if (group && svg) {
    // キーからはみ出す長い文字 (GESTURE_A など) は幅に収まるよう詰める
    for (const text of group.querySelectorAll('g.key text')) {
      if (text.children.length > 1 || text.getComputedTextLength() <= 48) continue;
      text.setAttribute('textLength', 48);
      text.setAttribute('lengthAdjust', 'spacingAndGlyphs');
    }
    // 表示中のレイヤーだけが収まるように切り出す
    const box = group.getBBox();
    const [dx, dy] = (group.getAttribute('transform').match(/-?[\d.]+/g) || [0, 0]).map(Number);
    svg.setAttribute('viewBox', `${box.x + dx - 8} ${box.y + dy - 8} ${box.width + 16} ${box.height + 20}`);
    svg.removeAttribute('width');
    svg.removeAttribute('height');
  }
  const assigned = keys => keys.filter(binding => binding !== '&trans' && binding !== '&none').length;
  const card = (name, i) => el('button', {
    className: i === activeLayer ? 'layer-card on' : 'layer-card',
    onclick: () => { $('layer-menu').hidden = true; showLayer(i); },
  }, el('i', {textContent: i}), el('b', {textContent: name}),
     el('small', {textContent: state.bindings ? `${assigned(state.bindings[i])} キーを割り当て` : `レイヤー ${i}`}));
  $('rail').replaceChildren(
    ...state.layers.map((name, i) => el('button', {className: i === activeLayer ? 'rail-tab on' : 'rail-tab', title: name,
      onclick: () => showLayer(i)}, el('i', {textContent: i}), el('span', {textContent: name}))),
    ...(state.editable ? [el('button', {className: 'rail-tab add', textContent: '＋ レイヤーを追加',
      onclick: () => go(() => openNode('keymap', -1))})] : []));
  $('layer-button').replaceChildren(el('i', {textContent: activeLayer}), state.layers[activeLayer] || '');
  $('layer-menu').replaceChildren(
    ...state.layers.map(card),
    ...(state.editable ? [el('button', {className: 'layer-card add', textContent: '＋ レイヤーを追加',
      onclick: () => { $('layer-menu').hidden = true; go(() => openNode('keymap', -1)); }})] : []));
  $('combo-open').hidden = !state.editable;
  paint();
  if (activeTab === 'keymap' && !browser.hidden) renderList();   // 表示中のレイヤーの印を付け直す
}

$('layer-button').onclick = () => { $('layer-menu').hidden = !$('layer-menu').hidden; };

addEventListener('click', e => { if (!e.target.closest('.picker')) $('layer-menu').hidden = true; });

addEventListener('keydown', e => { if (e.key === 'Escape') $('layer-menu').hidden = true; });

$('theme').onclick = e => {
  const theme = e.target.dataset.set;
  if (!theme) return;
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('theme', theme);
};

// コンボ設定: 新しいコンボを作る。図のキーをクリックして、同時に押すキーをいくつでも選べる
// (キーを編集中なら、そのキーを最初の 1 つとして選んでおく)
$('combo-open').onclick = () => {
  if (edit?.type === 'node' && edit.section === 'combos') {
    if (edit.picking) return go(closeEditor);   // コンボモード中にもう一度押したら、コンボモードをやめる
    edit.picking = true;   // コンボを編集中なら、そのキーを選び直す
    return paint();
  }
  const seed = edit?.type === 'key' && edit.layer === activeLayer ? [edit.pos] : [];
  go(() => {
    activeTab = 'combos';
    renderList();
    openNode('combos', -1);
    if (seed.length) setPositions(seed);
  });
};

// 右パネルの幅 (全体に対する割合) を境目のドラッグで変える。ダブルクリックで 7:3 に戻す
export const split = $('split'), mainEl = document.querySelector('main');

export let sideRatio = +localStorage.getItem('side') || 0.3;   // 右パネルの幅 (既定は 7:3)

export let railOpen = localStorage.getItem('rail') === 'open';

export const mainWidth = () => {
  const pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  return mainEl.getBoundingClientRect().width - pad * 2 - 16;
};

export function layoutSide() {
  let side = Math.max(0.18, Math.min(0.7, sideRatio));
  // レイヤー一覧を開いているあいだは、そのぶん右パネルを詰めてキー配置の幅を保つ
  // (ただし右パネルが狭くなりすぎないよう、340px は残す)
  if (railOpen && mainWidth() > 0) side = Math.max(Math.min(side, 340 / mainWidth()), side - 190 / mainWidth());
  mainEl.style.gridTemplateColumns = `minmax(0, ${1 - side}fr) 16px minmax(0, ${side}fr)`;
}

export function setRail(open) {
  railOpen = open;
  localStorage.setItem('rail', open ? 'open' : 'closed');
  $('rail').hidden = !open;
  $('rail-toggle').classList.toggle('on', open);
  layoutSide();
}

$('rail-toggle').append(icon('menu'));

$('rail-toggle').onclick = () => setRail(!railOpen);

setRail(railOpen);

addEventListener('resize', layoutSide);

split.onpointerdown = e => {
  split.setPointerCapture(e.pointerId);
  split.classList.add('drag');
  acClose();
};

split.onpointermove = e => {
  if (!split.classList.contains('drag')) return;
  const box = mainEl.getBoundingClientRect(), pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  // レイヤー一覧のぶん詰めて表示しているので、保存する割合には足し戻す
  const shown = (box.right - pad - e.clientX - 8) / mainWidth();
  sideRatio = Math.max(0.18, Math.min(0.7, shown + (railOpen ? 190 / mainWidth() : 0)));
  localStorage.setItem('side', sideRatio);
  layoutSide();
};

split.onpointerup = split.onpointercancel = () => split.classList.remove('drag');

split.ondblclick = () => { localStorage.removeItem('side'); sideRatio = 0.3; layoutSide(); };

export function renderList() {
  const sections = ['combos', 'macros', 'behaviors', 'conditional_layers', 'keymap'];
  const count = section => section === 'combos' ? state.combos.length : (state.sections?.[section] || []).length;
  $('tabs').replaceChildren(
    ...sections.map(section => el('button', {
      className: section === activeTab ? 'on' : '', onclick: () => { activeTab = section; renderList(); },
    }, section === 'conditional_layers' ? '条件付き' : TITLES[section], el('small', {textContent: count(section)}))),
    ...(state.editable ? [el('button', {className: 'add', textContent: '＋ 追加', onclick: () => openNode(activeTab, -1)})] : []));

  let rows;
  if (activeTab === 'combos') {
    rows = state.combos.map((c, i) => {
      const all = c.layers.length === state.layers.length;
      const meta = [c.name, all ? '全レイヤー' : c.layers.join(', ')];
      return el('li', {
        onmouseenter: () => edit || highlight([i], true),
        onmouseleave: () => edit || clear(),
        onclick: () => state.editable && openNode('combos', i),
      }, keyChips(c.positions, comboOut(c)), el('div', {className: 'meta', textContent: meta.filter(Boolean).join(' · ')}));
    });
  } else if (activeTab === 'keymap') {
    // レイヤーの設定 (名前、エンコーダーの動作、追加と削除)。クリックでそのレイヤーを表示して設定を開く
    rows = (state.sections?.keymap || []).map((node, i) => {
      const props = Object.fromEntries(node.props);
      const used = (state.bindings?.[i] || []).filter(binding => binding !== '&trans' && binding !== '&none').length;
      return el('li', {className: i === activeLayer ? 'layer-row cur' : 'layer-row', onclick: () => { showLayer(i); openNode('keymap', i); }},
        el('span', {className: 'out'}, el('i', {textContent: i}), state.layers[i] || node.name),
        ...(node.note ? [el('div', {className: 'note-text', textContent: node.note})] : []),
        ...(props['sensor-bindings'] ? [el('div', {className: 'keys'}, el('span', {className: 'meta', textContent: 'エンコーダー'}), viz(props['sensor-bindings']))] : []),
        el('div', {className: 'meta', textContent: `${node.name} · ${used} キーを割り当て`}));
    });
  } else {
    rows = (state.sections?.[activeTab] || []).map((node, i) => {
      const props = Object.fromEntries(node.props);
      const kind = (props.compatible || '').replace(/"|zmk,(behavior-)?/g, '');
      const detail = (props.bindings || Object.entries(props).map(([k, v]) => `${k} = ${v}`).join('; ')).replace(/\s+/g, ' ');
      const shown = ['macros', 'behaviors'].includes(activeTab) ? vizOf(() => defAct(activeTab, props) || {t: 'ghost', text: ''}) : '';
      return el('li', {onclick: () => openNode(activeTab, i)},
        el('span', {className: 'out', textContent: node.label ? '&' + node.label : node.name}),
        ...(node.note ? [el('div', {className: 'note-text', textContent: node.note})] : []), shown,
        el('div', {className: 'meta', textContent: shown ? kind : [kind, detail].filter(Boolean).join(' · ')}));
    });
  }
  if (!rows.length) rows = [el('li', {className: 'empty', textContent: 'まだありません。'})];
  list.replaceChildren(...rows);
}

export function render() {
  drawBoard();
  map.classList.toggle('editable', !!state.editable);
  countUsage();
  renderList();
  showLayer(activeLayer);
  showInfo();
}

export async function refresh() {
  try {
    const next = await (await fetch('/state')).json();
    statusEl.classList.remove('down');
    if (boot && next.boot !== boot) return location.reload();   // サーバーが新しくなった
    boot = next.boot;
    if (next.version !== version) {
      version = next.version;
      if (next.layers?.length) { setState(next); render(); }
      const problem = next.error ? '読み取りエラー (直前の内容を表示中): ' + next.error : next.note;
      errorEl.style.display = problem ? 'block' : 'none';
      errorEl.textContent = problem || '';
      statusEl.textContent = 'ファイルを監視中 · 更新 ' + new Date().toLocaleTimeString();
      statusEl.classList.add('flash');
      setTimeout(() => statusEl.classList.remove('flash'), 900);
    }
  } catch {
    statusEl.classList.add('down');
    statusEl.textContent = 'サーバーに接続できません';
  }
}

// サーバーからの知らせ (キーマップが変わった / 画面のファイルが変わった) を受けて更新する
export function listen() {
  const source = new EventSource('/events');
  source.onmessage = e => {
    const data = JSON.parse(e.data);
    if (data.reload) location.reload();
    else if (data.boot !== boot || data.version !== version) refresh();
  };
  source.onerror = () => {   // 切れても EventSource が自動でつなぎ直す
    statusEl.classList.add('down');
    statusEl.textContent = 'サーバーに接続できません';
  };
}

refresh().then(listen);
