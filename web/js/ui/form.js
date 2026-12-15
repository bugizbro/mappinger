// レイヤー・コンボ・マクロ・Behavior・条件付きレイヤーの編集フォーム。

import {bindingList, defAct, paramsOf, tokensOf} from '../core/binding.js';
import {bindingContext, layerRows, rank, shownAs} from '../core/complete.js';
import {bindingRulesFor, cellsProp, fieldInfoFor, formatValue, joinBindings, knownPropsFor} from '../core/fields.js';
import {state} from '../core/store.js';
import {cellsFor, COMPATIBLES, ENUMS, isCells, KEY_ROWS, MACRO_SHORT, NODE_PROPS, REQUIRED, TEMPLATES, TITLES} from '../core/zmk.js';
import {editor, el, fit, icon, layerGroups, layerOf, map} from './dom.js';
import {finishEditor, paint, send, startEditor} from './editor.js';
import {acClose, complete, pickToken} from './popup.js';
import {app} from './session.js';
import {showLayer} from './view.js';
import {slotValue, viz, vizOf} from './viz.js';

export const compatibleNow = () => app.edit?.rows?.find(row => row.name.value.trim() === 'compatible')?.value.value || '';

// いま編集しているノードで使えるプロパティ (種類が分からなければ null)
export const knownProps = section => knownPropsFor(section, compatibleNow());

export function propNameContext(section, row, text) {
  const taken = app.edit.rows.filter(r => r !== row).map(r => r.name.value.trim());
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

export const fieldInfo = (section, name, value) => fieldInfoFor(section, compatibleNow(), name, value);

// 種類を変えたら、引数の数 (#binding-cells) もそれに合わせる
export function syncCells() {
  const want = cellsProp(compatibleNow());
  if (!want) return;
  app.edit.rows = app.edit.rows.filter(row => !isCells(row.name.value.trim()) || row.name.value.trim() === want[0]);
  const row = app.edit.rows.find(r => r.name.value.trim() === want[0]) || addProp(want[0], '');
  row.value.value = want[1];
  row.skip = false;
}

export const bindingRules = (section, name) => bindingRulesFor(section, compatibleNow(), name);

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
    const text = joinBindings(rules, items);
    set(text, !text);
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
  const drop = () => { app.edit.rows = app.edit.rows.filter(r => r !== row); renderFields(); };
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
    // <…> に書けるのは 0 以上の整数だけ。小数点・符号・指数 (1.5、-5、1e3) は打たせない
    input.addEventListener('beforeinput', e => { if (e.data && /\D/.test(e.data)) e.preventDefault(); });
    input.oninput = () => {
      let text = input.value;
      if (text && !/^\d+$/.test(text)) {   // 貼り付けなどで入ったものは整数に直す
        const n = Math.max(0, Math.trunc(Number(text)));
        text = input.value = Number.isSafeInteger(n) ? String(n) : '';
      }
      // 先頭の 0 は落とす (devicetree では 010 が 8 進数になる)
      text === '' && !required ? set('', true) : set(formatValue.number(text.replace(/^0+(?=\d)/, '') || '0'));
    };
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
      const call = '&' + (app.edit.label.value || app.edit.name.value || 'name') + ['', ' ‹引数1›', ' ‹引数1› ‹引数2›'][cells || 0];
      if (cells !== undefined) block = el('div', {}, block, el('div', {className: 'call'}, 'キーに割り当てるときの書き方', el('code', {textContent: call})));
    }
  } else if (info.type === 'layers') {
    const empty = required ? '' : name === 'layers' ? '未選択 = 全レイヤーで有効' : '未選択';
    block = togglesControl(layerOptions, value.match(/\d+/g) || [], picked => set(formatValue.layers(picked), !picked.length), empty);
  } else if (info.type === 'mods') {
    const mods = ENUMS.mods.map(mod => [mod.names[0], `${mod.mark} ${mod.desc}`]);
    block = togglesControl(mods, value.match(/MOD_\w+/g) || [], picked => set(formatValue.mods(picked), !picked.length), '未選択');
  } else if (info.type === 'string' || info.type === 'numbers') {
    const text = el('input', {value: value.slice(1, -1).trim(), spellcheck: false,
                              placeholder: info.type === 'numbers' ? 'キーの位置 (例: 0 1 2)' : '未設定'});
    text.oninput = () => { const next = formatValue[info.type](text.value); set(next, !next); };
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
  const section = app.edit.section;
  acClose();
  // まだ設定していない項目も、入力欄だけ出しておく (何も入れなければ保存しない)
  app.edit.rows = app.edit.rows.filter(row => !(row.auto && row.skip));
  const taken = app.edit.rows.map(row => row.name.value.trim());
  for (const [name] of knownProps(section) || NODE_PROPS) {
    if (taken.includes(name)) continue;
    Object.assign(addProp(name, ''), {auto: true, skip: true});
  }
  const set = [], unset = [];
  for (const row of app.edit.rows) {
    const later = row.auto && row.skip;
    row.box = fieldFor(row, section);
    if (row.box) (later ? unset : set).push(row.box);
  }
  app.edit.props.replaceChildren(...set,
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
  app.edit = {type: 'node', section, index, version: app.version, rows: [], picking: section === 'combos' && isNew};
  startEditor(isNew ? `${TITLES[section]}を追加` : TITLES[section]);
  if (section === 'combos' && !isNew && !layerGroups()[app.activeLayer]?.querySelector('g.combopos-' + index)) {
    const box = map.querySelector('g.combopos-' + index);
    if (box) showLayer(layerGroups().indexOf(layerOf(box)));
  }

  if (source?.note) editor.append(el('div', {className: 'note-text', textContent: source.note}));
  app.edit.props = el('div', {className: 'fields'});
  const fill = props => {
    app.edit.rows = [];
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
  app.edit.name = el('input', {value: source?.name || ''});     // 画面には出さない、値の入れ物
  app.edit.label = el('input', {value: source?.label || ''});
  const withLabel = isNew ? template[0][1] : !!source.label || section === 'macros' || section === 'behaviors';
  const linked = isNew || !source.label || source.label === source.name;
  const shown = el('input', {
    className: 'title-name', value: (withLabel && source?.label) || source?.name || '', placeholder: '名前を入力',
    spellcheck: false, autocomplete: 'off',
    title: withLabel ? '名前を変える (キーに割り当てるときは &名前 と書きます)' : '名前を変える',
  });
  const fitName = () => { shown.size = Math.max(shown.value ? 4 : 9, [...shown.value].length + 1); };
  shown.oninput = () => {
    if (withLabel) app.edit.label.value = shown.value;
    if (!withLabel || linked) app.edit.name.value = shown.value;
    fitName();
  };
  fitName();
  editor.querySelector('.tools').before(...(withLabel ? [el('span', {className: 'amp', textContent: '&'})] : []), shown);

  if (section === 'combos') {
    app.edit.chips = el('div');
    app.edit.pick = el('button', {onclick: () => { app.edit.picking = !app.edit.picking; paint(); }});
    editor.append(el('label', {textContent: '同時に押すキー'}),
                  el('div', {className: 'pickrow'}, app.edit.chips, app.edit.pick));
  }
  editor.append(el('label', {textContent: '設定'}), app.edit.props);
  // 新しいコンボは、いま見ているレイヤーで有効にしておく
  const initial = section === 'combos'
    ? template[0][2].map(([name, value]) => [name, name === 'layers' ? `<${app.activeLayer}>` : value])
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
  const section = app.edit.section;
  complete(row.name, (text, caret) => propNameContext(section, row, text), {onFocus: true});
  complete(row.value, (text, caret) => propValueContext(section, row, text, caret));
  app.edit.rows.push(row);
  return row;
}

// このノードで使えないプロパティ名 (打ち間違いなど) に印を付ける
export function checkProps() {
  const known = knownProps(app.edit.section)?.map(([name]) => name);
  for (const row of app.edit.rows) {
    const name = row.name.value.trim();
    row.box?.classList.toggle('warn', !!known && !!name && !known.includes(name));
  }
  // bindings の内容を図解する (マクロや Hold-Tap は、ほかのプロパティも見て中身を展開する)
  const props = Object.fromEntries(app.edit.rows.filter(row => !row.skip).map(row => [row.name.value.trim(), row.value.value]));
  const whole = ['macros', 'behaviors'].includes(app.edit.section);
  for (const row of app.edit.rows) {
    const name = row.name.value.trim();
    if (!row.preview) continue;
    if (!/^(sensor-)?bindings$/.test(name) || !row.value.value.replace(/[<>,\s]/g, '')) row.preview.replaceChildren();
    else if (whole) row.preview.replaceChildren(vizOf(() => defAct(app.edit.section, props) || {t: 'ghost', text: ''}));
    else row.preview.replaceChildren(viz(row.value.value));
  }
}
