// ---- ホバー: 詳細表示とハイライト ----

function highlight(indexes, dim) {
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

function clear() {
  map.classList.remove('dim');
  list.classList.remove('filtered');
  for (const node of document.querySelectorAll('.hl')) node.classList.remove('hl');
}

function showInfo(...content) {
  info.replaceChildren(...(content.length ? content : [el('span', {className: 'hint', textContent:
    state.editable ? 'キーやコンボにカーソルを合わせると詳細を表示します。クリックで編集できます。'
                   : 'キーやコンボにカーソルを合わせると詳細を表示します。'})]));
}

// カーソルの下のキーに印を付ける
function hot(key) {
  map.querySelector('g.key.hot')?.classList.remove('hot');
  key?.classList.add('hot');
}

const comboOut = combo => combo.raw ? viz(combo.raw) : el('span', {className: 'out', textContent: combo.label});
const comboInfo = i => keyChips(state.combos[i].positions, comboOut(state.combos[i]));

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

function startEditor(title) {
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

function finishEditor(...extraButtons) {
  edit.saveButton = el('button', {className: 'primary', textContent: '保存', onclick: save});
  editor.append(el('div', {className: 'buttons'}, edit.saveButton, ...extraButtons), edit.message);
  edit.clean = snapshot();   // 開いた時点の内容。これと違えば未保存の変更がある
  paint();
}
