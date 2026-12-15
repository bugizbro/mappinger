// ---- ノードの編集フォーム ----
// プロパティは生の文字列ではなく、種類に合った入力欄で編集する。そのノードで使える設定は最初から全部並べ、
// 何も入れなければ書かない (= ZMK の既定値)。使える設定はノードの種類 (compatible) で変わるので、そのつど作り直す。

const REQUIRED = ['compatible', '#binding-cells', '#sensor-binding-cells', 'bindings', 'key-positions', 'if-layers', 'then-layer'];
const FIELD_TYPES = {
  bindings: 'bindings', 'sensor-bindings': 'bindings', 'key-positions': 'positions',
  'hold-trigger-key-positions': 'numbers', layers: 'layers', 'if-layers': 'layers', 'then-layer': 'layer',
  mods: 'mods', 'keep-mods': 'mods', flavor: 'enum', compatible: 'enum', '#binding-cells': 'enum',
  '#sensor-binding-cells': 'enum', 'display-name': 'string',
};
// その入力欄で扱える書き方か (扱えない値は、壊さないよう生の文字列のまま編集する)
const FIELD_SHAPE = {
  number: /^<\s*\d+\s*>$/, numbers: /^<[\d\s]*>$/, layers: /^<[\d\s]*>$/, layer: /^<\s*\d+\s*>$/,
  mods: /^<\s*\(?\s*MOD_\w+(\s*\|\s*MOD_\w+)*\s*\)?\s*>$/, string: /^"[^"]*"$/, flag: /^$/,
};
// 種類ごとに決まっている、呼び出すときの引数の数 (#binding-cells)。種類から決まるので入力欄は出さない
const CELLS = {macro: 0, 'macro-one-param': 1, 'macro-two-param': 2, 'hold-tap': 2, 'tap-dance': 0, 'mod-morph': 0,
               'sticky-key': 1, 'sensor-rotate': 0, 'sensor-rotate-var': 2, 'caps-word': 0, 'key-repeat': 0};
const cellsFor = compatible => CELLS[compatible.replace(/"|zmk,behavior-/g, '').trim()];
const isCells = name => /^#(sensor-)?binding-cells$/.test(name);

function fieldInfo(section, name, value) {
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
function syncCells() {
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
function bindingRules(section, name) {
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
function tokenChips(input, opts, box) {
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
function bindingsControl(row, section, set) {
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
function togglesControl(options, picked, onchange, emptyLabel) {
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
function choiceControl(options, value, onchange) {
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
function fieldFor(row, section) {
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
function renderFields() {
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

function openNode(section, index) {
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
function addProp(name, value) {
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
function checkProps() {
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

const positionRow = () => edit.rows.find(row => row.name.value.trim() === 'key-positions');
const positions = () => (positionRow()?.value.value.match(/\d+/g) || []).map(Number);
function setPositions(next) {
  const row = positionRow();
  (row || addProp('key-positions', '')).value.value = `<${next.join(' ')}>`;
  if (!row) renderFields();
  paint();
}

function closeEditor() {
  acClose();
  edit = null;
  editor.hidden = true;
  browser.hidden = false;
  if (activeTab === 'keymap') renderList();   // 表示中のレイヤーの印を付け直す
  paint();
}

// 編集中の対象を図の上に示す
function paint() {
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

function save() {
  if (edit.type === 'key')
    return send({op: 'key', layer: edit.layer, pos: edit.pos, binding: edit.input.value});
  return send({
    op: 'node-save', section: edit.section, index: edit.index,
    name: edit.name.value, label: edit.label.value,
    props: edit.rows.filter(row => row.name.value.trim() && !row.skip).map(row => [row.name.value, row.value.value]),
  });
}

async function send(request) {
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

function notice(text) {
  const message = edit.message;
  message.textContent = '✓ ' + text;
  message.className = 'alert ok';
  message.style.display = 'block';
  setTimeout(() => { message.style.display = 'none'; }, 2500);
}
