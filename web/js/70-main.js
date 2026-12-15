// ---- 描画と自動更新 ----

function showLayer(index) {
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
const split = $('split'), mainEl = document.querySelector('main');
let sideRatio = +localStorage.getItem('side') || 0.3;   // 右パネルの幅 (既定は 7:3)
let railOpen = localStorage.getItem('rail') === 'open';
const mainWidth = () => {
  const pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  return mainEl.getBoundingClientRect().width - pad * 2 - 16;
};
function layoutSide() {
  let side = Math.max(0.18, Math.min(0.7, sideRatio));
  // レイヤー一覧を開いているあいだは、そのぶん右パネルを詰めてキー配置の幅を保つ
  // (ただし右パネルが狭くなりすぎないよう、340px は残す)
  if (railOpen && mainWidth() > 0) side = Math.max(Math.min(side, 340 / mainWidth()), side - 190 / mainWidth());
  mainEl.style.gridTemplateColumns = `minmax(0, ${1 - side}fr) 16px minmax(0, ${side}fr)`;
}
function setRail(open) {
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

function renderList() {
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

function render() {
  drawBoard();
  map.classList.toggle('editable', !!state.editable);
  countUsage();
  renderList();
  showLayer(activeLayer);
  showInfo();
}

async function refresh() {
  try {
    const next = await (await fetch('/state')).json();
    statusEl.classList.remove('down');
    if (boot && next.boot !== boot) return location.reload();   // サーバーが新しくなった
    boot = next.boot;
    if (next.version !== version) {
      version = next.version;
      if (next.layers?.length) { state = next; render(); }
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
function listen() {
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
