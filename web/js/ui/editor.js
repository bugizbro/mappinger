// 編集画面の共通部分: 開く・閉じる、未保存の変更の確認、保存。

import {state} from '../core/store.js';
import {refresh} from './app.js';
import {choiceBox} from './dialog.js';
import {$, browser, composing, editor, el, icon, layerGroups, map} from './dom.js';
import {addProp, openNode, renderFields} from './form.js';
import {openKey} from './keyeditor.js';
import {acClose} from './popup.js';
import {app} from './session.js';
import {clear, renderList} from './view.js';
import {keyChips} from './viz.js';

export function startEditor(title) {
  clear();
  acClose();
  app.edit.message = el('div', {className: 'alert'});
  editor.replaceChildren(el('div', {className: 'title'}, title, el('span', {className: 'tools'},
    el('button', {type: 'button', className: 'icon', title: '閉じる (Esc)', onclick: () => go(closeEditor)}, icon('close')))));
  editor.hidden = false;
  editor.tabIndex = -1;
  browser.hidden = true;
  editor.scrollTop = 0;
  editor.onkeydown = e => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !composing(e)) save();
    if (e.key === 'Escape') go(closeEditor);
  };
  editor.oninput = editor.onclick = markDirty;
}

export function finishEditor(...extraButtons) {
  app.edit.saveButton = el('button', {className: 'primary', textContent: '保存', onclick: save});
  editor.append(el('div', {className: 'buttons'}, app.edit.saveButton, ...extraButtons), app.edit.message);
  app.edit.clean = snapshot();   // 開いた時点の内容。これと違えば未保存の変更がある
  paint();
}

// ---- 未保存の変更 ----
export function snapshot() {
  if (app.edit.type === 'key') return app.edit.input.value.trim().replace(/\s+/g, ' ');
  const fresh = app.edit.section === 'combos' && app.edit.index < 0;   // 作りかけのコンボは、キーを選んだだけなら黙って閉じてよい
  return JSON.stringify([app.edit.name.value, app.edit.label.value,
    app.edit.rows.filter(row => row.name.value.trim() && !row.skip && !(fresh && row.name.value.trim() === 'key-positions'))
      .map(row => [row.name.value.trim(), row.value.value.trim()])]);
}

export const isDirty = () => !!app.edit && app.edit.clean !== undefined && snapshot() !== app.edit.clean;

export function markDirty() {
  app.edit?.saveButton?.classList.toggle('dirty', isDirty());
  if (app.edit?.revert) app.edit.revert.disabled = !isDirty();   // 変更があるときだけ押せる
}

// 編集画面を閉じたり入れ替えたりする前に呼ぶ。続けてよければ true
export async function leave() {
  if (!isDirty()) return true;
  acClose();
  const target = app.edit;
  const answer = await choiceBox('変更を保存しますか？',
    [el('div', {className: 'hint', textContent: 'まだ保存していない変更があります。'})],
    [['保存する', 'save', 'primary'], ['保存しない', 'discard'], ['キャンセル', null]]);
  if (answer === 'discard') return true;
  if (answer !== 'save' || app.edit !== target) return false;
  return save();   // 保存に失敗したら (書式エラーなど) 画面に残る
}

export const go = async action => { if (await leave()) action(); };

export const positionRow = () => app.edit.rows.find(row => row.name.value.trim() === 'key-positions');

export const positions = () => (positionRow()?.value.value.match(/\d+/g) || []).map(Number);

export function setPositions(next) {
  const row = positionRow();
  (row || addProp('key-positions', '')).value.value = `<${next.join(' ')}>`;
  if (!row) renderFields();
  paint();
}

export function closeEditor() {
  acClose();
  app.edit = null;
  editor.hidden = true;
  browser.hidden = false;
  if (app.activeTab === 'keymap') renderList();   // 表示中のレイヤーの印を付け直す
  paint();
}

// 編集中の対象を図の上に示す
export function paint() {
  markDirty();
  if (app.edit) map.classList.remove('dim');
  $('combo-open').classList.toggle('on', !!app.edit?.picking);
  for (const node of map.querySelectorAll('.sel')) node.classList.remove('sel');
  map.classList.toggle('picking', !!app.edit?.picking);
  $('pickbar').hidden = !app.edit?.picking;
  if (!app.edit) return;
  if (app.edit.type === 'key') {
    layerGroups()[app.edit.layer]?.querySelector('g.keypos-' + app.edit.pos)?.classList.add('sel');
  } else if (app.edit.section === 'combos') {
    const now = positions();
    for (const p of now)
      for (const node of map.querySelectorAll('g.keypos-' + p)) node.classList.add('sel');
    for (const node of map.querySelectorAll('g.combopos-' + app.edit.index)) node.classList.add('sel');
    if (!app.edit.chips) return;   // フォームを組み立てている途中 (別レイヤーのコンボを開いて、図だけ先に切り替えたとき)
    app.edit.chips.replaceChildren(now.length ? keyChips(now) : el('span', {className: 'meta', textContent: '(未選択)'}));
    app.edit.pick.textContent = app.edit.picking ? '選択を終了' : now.length ? 'キーを選び直す' : 'キーを選ぶ';
    app.edit.pick.classList.toggle('primary', app.edit.picking);
    $('pick-count').textContent = `図のキーをクリックして追加・解除 · ${now.length} 個選択中`;
  }
}

export function save() {
  if (app.edit.type === 'key')
    return send({op: 'key', layer: app.edit.layer, pos: app.edit.pos, binding: app.edit.input.value});
  return send({
    op: 'node-save', section: app.edit.section, index: app.edit.index,
    name: app.edit.name.value, label: app.edit.label.value,
    props: app.edit.rows.filter(row => row.name.value.trim() && !row.skip).map(row => [row.name.value, row.value.value]),
  });
}

export async function send(request) {
  const target = app.edit;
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
    show(target.message, result.error, 'alert');
    target.message.scrollIntoView({block: 'nearest'});   // ボタンの下に出るので、見える位置まで動かす
    return false;
  }
  // レイヤーを動かしたり足したりしたら、そのレイヤーを表示し続ける
  const added = request.op === 'node-save' && request.index < 0;
  if (request.section === 'keymap') {
    if (request.op === 'node-move') app.activeLayer = request.index + request.delta;
    if (added) app.activeLayer = Infinity;
  }
  if (request.op === 'node-delete' || (added && request.section === 'keymap')) {
    closeEditor();
    refresh();
    return true;
  }
  // 保存したあとも、選択していたものの編集画面を開いたままにする
  await refresh();
  if (app.edit !== target) return true;   // 待っている間に別のものを開いた
  const index = added ? (state.sections?.[request.section] || []).length - 1
    : request.op === 'node-move' ? request.index + request.delta : request.index;
  if (!state.editable) closeEditor();
  else if (request.op === 'key' && state.bindings[target.layer]?.[target.pos] !== undefined) openKey(target.layer, target.pos);
  else if (request.op !== 'key' && state.sections[request.section]?.[index]) openNode(request.section, index);
  else closeEditor();
  if (app.edit) notice('保存しました');
  return true;
}

// 編集画面の下にメッセージを出す。前のお知らせを消すタイマーが残っていれば止める
// (あとから出したエラーや次のお知らせを、前のタイマーが消してしまわないように)
const timers = new WeakMap();

function show(message, text, className) {
  clearTimeout(timers.get(message));
  timers.delete(message);
  message.textContent = text;
  message.className = className;
  message.style.display = 'block';
}

export function notice(text) {
  const message = app.edit.message;
  show(message, '✓ ' + text, 'alert ok');
  timers.set(message, setTimeout(() => { message.style.display = 'none'; }, 2500));
}
