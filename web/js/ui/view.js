// 図と右パネルの一覧の表示、図の上での操作 (ホバー、クリック、レイヤーの切り替え)。

import {defAct, kindOf} from '../core/binding.js';
import {countUsage, state} from '../core/store.js';
import {KINDS, TITLES} from '../core/zmk.js';
import {drawBoard} from './board.js';
import {$, browser, el, info, layerGroups, layerOf, list, map, numberIn} from './dom.js';
import {closeEditor, go, paint, positions, setPositions} from './editor.js';
import {openNode} from './form.js';
import {openKey} from './keyeditor.js';
import {app} from './session.js';
import {baseCap, keyChips, viz, vizOf} from './viz.js';

export const comboRows = () => app.activeTab === 'combos' ? list.children : [];

// ---- ホバー: 詳細表示とハイライト ----

export function highlight(indexes, dim) {
  clear();
  map.classList.toggle('dim', !!dim && indexes.length > 0 && !app.edit);
  if (indexes.length) list.classList.toggle('filtered', app.activeTab === 'combos');
  const layer = layerGroups()[app.activeLayer];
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
    if (!app.edit) highlight([i], true);
  } else if (key) {
    const pos = numberIn(key, 'keypos');
    const layer = layerOf(key);
    hot(key);
    const related = state.combos.flatMap((c, i) =>
      c.positions.includes(pos) && layer.querySelector('g.combopos-' + i) ? [i] : []);
    const binding = state.bindings?.[app.activeLayer]?.[pos];
    showInfo(baseCap(pos),
             el('span', {className: 'meta', textContent: `位置 ${pos}`}),
             ...(binding ? [viz(binding), el('code', {textContent: binding}),
                            el('span', {className: 'chip', textContent: KINDS[kindOf(binding)]})] : []),
             ...related.flatMap(i => [el('span', {className: 'chip', textContent: 'コンボ'}), comboInfo(i)]));
    if (!app.edit) highlight(related, false);
  } else {
    hot(null);
    showInfo();
    if (!app.edit) clear();
  }
});

map.addEventListener('mouseleave', () => { hot(null); showInfo(); if (!app.edit) clear(); });

// ---- クリック: レイヤー移動と編集 ----

map.addEventListener('mousedown', e => { if (e.shiftKey) e.preventDefault(); });   // 文字が選択されないように

map.addEventListener('click', e => {
  const link = e.target.closest('a');
  if (link) {  // 長押しで出るレイヤー名をクリック → そのレイヤーへ
    e.preventDefault();
    const target = state.layers.indexOf(decodeURIComponent(link.getAttribute('href').slice(1)));
    if (target >= 0 && !app.edit?.picking) return go(() => { if (app.edit) closeEditor(); showLayer(target); });
  }
  if (!state.editable) return;
  const combo = e.target.closest('g.combo');
  const key = e.target.closest('g.key');
  if (e.shiftKey && key && !app.edit?.picking) {
    // Shift + クリック: そのキーを含むコンボの設定に入る (編集中のキーがあれば、それも組み合わせに入れる)
    if (app.edit?.type === 'node' && app.edit.section === 'combos') app.edit.picking = true;
    else {
      const pos = numberIn(key, 'keypos');
      const seed = app.edit?.type === 'key' && app.edit.layer === app.activeLayer && app.edit.pos !== pos ? [app.edit.pos] : [];
      return go(() => { openNode('combos', -1); setPositions([...seed, pos].sort((a, b) => a - b)); });
    }
  }
  if (app.edit?.picking) {
    // キー複数選択モード: キーのクリックでコンボの組み合わせに追加・解除する
    if (!key) return;
    const pos = numberIn(key, 'keypos');
    const now = positions();
    setPositions(now.includes(pos) ? now.filter(p => p !== pos) : [...now, pos].sort((a, b) => a - b));
  } else if (combo) {
    // 選択は常に 1 つ。選択中のものをもう一度クリックすると選択を外す
    const index = numberIn(combo, 'combopos');
    const same = app.edit?.section === 'combos' && app.edit.index === index;
    go(() => same ? closeEditor() : openNode('combos', index));
  } else if (key) {
    const pos = numberIn(key, 'keypos');
    const same = app.edit?.type === 'key' && app.edit.layer === app.activeLayer && app.edit.pos === pos;
    go(() => same ? closeEditor() : openKey(app.activeLayer, pos));
  }
});

$('pick-done').onclick = () => { app.edit.picking = false; paint(); };

// ---- 描画と自動更新 ----

export function showLayer(index) {
  const groups = layerGroups();
  app.activeLayer = Math.max(0, Math.min(index, groups.length - 1));
  groups.forEach((group, i) => { group.style.display = i === app.activeLayer ? '' : 'none'; });
  const group = groups[app.activeLayer];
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
    className: i === app.activeLayer ? 'layer-card on' : 'layer-card',
    onclick: () => { $('layer-menu').hidden = true; showLayer(i); },
  }, el('i', {textContent: i}), el('b', {textContent: name}),
     el('small', {textContent: state.bindings ? `${assigned(state.bindings[i])} キーを割り当て` : `レイヤー ${i}`}));
  $('rail').replaceChildren(
    ...state.layers.map((name, i) => el('button', {className: i === app.activeLayer ? 'rail-tab on' : 'rail-tab', title: name,
      onclick: () => showLayer(i)}, el('i', {textContent: i}), el('span', {textContent: name}))),
    ...(state.editable ? [el('button', {className: 'rail-tab add', textContent: '＋ レイヤーを追加',
      onclick: () => go(() => openNode('keymap', -1))})] : []));
  $('layer-button').replaceChildren(el('i', {textContent: app.activeLayer}), state.layers[app.activeLayer] || '');
  $('layer-menu').replaceChildren(
    ...state.layers.map(card),
    ...(state.editable ? [el('button', {className: 'layer-card add', textContent: '＋ レイヤーを追加',
      onclick: () => { $('layer-menu').hidden = true; go(() => openNode('keymap', -1)); }})] : []));
  $('combo-open').hidden = !state.editable;
  paint();
  if (app.activeTab === 'keymap' && !browser.hidden) renderList();   // 表示中のレイヤーの印を付け直す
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
  if (app.edit?.type === 'node' && app.edit.section === 'combos') {
    if (app.edit.picking) return go(closeEditor);   // コンボモード中にもう一度押したら、コンボモードをやめる
    app.edit.picking = true;   // コンボを編集中なら、そのキーを選び直す
    return paint();
  }
  const seed = app.edit?.type === 'key' && app.edit.layer === app.activeLayer ? [app.edit.pos] : [];
  go(() => {
    app.activeTab = 'combos';
    renderList();
    openNode('combos', -1);
    if (seed.length) setPositions(seed);
  });
};

export function renderList() {
  const sections = ['combos', 'macros', 'behaviors', 'conditional_layers', 'keymap'];
  const count = section => section === 'combos' ? state.combos.length : (state.sections?.[section] || []).length;
  $('tabs').replaceChildren(
    ...sections.map(section => el('button', {
      className: section === app.activeTab ? 'on' : '', onclick: () => { app.activeTab = section; renderList(); },
    }, section === 'conditional_layers' ? '条件付き' : TITLES[section], el('small', {textContent: count(section)}))),
    ...(state.editable ? [el('button', {className: 'add', textContent: '＋ 追加', onclick: () => openNode(app.activeTab, -1)})] : []));

  let rows;
  if (app.activeTab === 'combos') {
    rows = state.combos.map((c, i) => {
      const all = c.layers.length === state.layers.length;
      const meta = [c.name, all ? '全レイヤー' : c.layers.join(', ')];
      return el('li', {
        onmouseenter: () => app.edit || highlight([i], true),
        onmouseleave: () => app.edit || clear(),
        onclick: () => state.editable && openNode('combos', i),
      }, keyChips(c.positions, comboOut(c)), el('div', {className: 'meta', textContent: meta.filter(Boolean).join(' · ')}));
    });
  } else if (app.activeTab === 'keymap') {
    // レイヤーの設定 (名前、エンコーダーの動作、追加と削除)。クリックでそのレイヤーを表示して設定を開く
    rows = (state.sections?.keymap || []).map((node, i) => {
      const props = Object.fromEntries(node.props);
      const used = (state.bindings?.[i] || []).filter(binding => binding !== '&trans' && binding !== '&none').length;
      return el('li', {className: i === app.activeLayer ? 'layer-row cur' : 'layer-row', onclick: () => { showLayer(i); if (state.editable) openNode('keymap', i); }},
        el('span', {className: 'out'}, el('i', {textContent: i}), state.layers[i] || node.name),
        ...(node.note ? [el('div', {className: 'note-text', textContent: node.note})] : []),
        ...(props['sensor-bindings'] ? [el('div', {className: 'keys'}, el('span', {className: 'meta', textContent: 'エンコーダー'}), viz(props['sensor-bindings']))] : []),
        el('div', {className: 'meta', textContent: `${node.name} · ${used} キーを割り当て`}));
    });
  } else {
    rows = (state.sections?.[app.activeTab] || []).map((node, i) => {
      const props = Object.fromEntries(node.props);
      const kind = (props.compatible || '').replace(/"|zmk,(behavior-)?/g, '');
      const detail = (props.bindings || Object.entries(props).map(([k, v]) => `${k} = ${v}`).join('; ')).replace(/\s+/g, ' ');
      const shown = ['macros', 'behaviors'].includes(app.activeTab) ? vizOf(() => defAct(app.activeTab, props) || {t: 'ghost', text: ''}) : '';
      return el('li', {onclick: () => state.editable && openNode(app.activeTab, i)},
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
  showLayer(app.activeLayer);
  showInfo();
}
