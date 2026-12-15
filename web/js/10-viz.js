// ---- 動作の図解 ----
// バインディングを「何がどの順で押されるか」の木にして、アイコンで描く。
//   同時に押すもの (LG(V)、コンボ) は + でつないで 1 つの枠に入れる
//   順番に押すもの (マクロのタップ) は → でつなぐ
//   押したままにする区間 (macro_press 〜 macro_release) は下側の枠で囲む

const ICONS = {
  tap: [['M4.5 2v6M2.5 6l2 2 2-2M9.5 8V2M7.5 4l2-2 2 2'], ['M2 12h10', 2.4]],
  hold: [['M7 1.5v7M4.2 5.8L7 8.6l2.8-2.8'], ['M2 12h10', 2.4]],
  release: [['M7 8.6v-7M4.2 4.3L7 1.5l2.8 2.8'], ['M2 12h10', 2.4]],
  next: [['M1.5 7h10M8 3.5L11.5 7 8 10.5']],
  gives: [['M1.5 5h8M1.5 9h8M8 2l4.5 5L8 12']],
  pause: [['M5 3v8M9 3v8']],
  clock: [['M7 12.5a5.5 5.5 0 1 0 0-11 5.5 5.5 0 0 0 0 11zM7 4v3.2l2 1.3']],
  layer: [['M7 2l5 2.8-5 2.8-5-2.8zM2 8.2L7 11l5-2.8']],
  mouse: [['M3.8 5.2a3.2 3.2 0 0 1 6.4 0v3.6a3.2 3.2 0 0 1-6.4 0zM7 2v3.2']],
  copy: [['M5 4.5h6.5v8H5zM2.5 9.5v-8H9']],
  menu: [['M2 3.5h10M2 7h10M2 10.5h10']],
  close: [['M3 3l8 8M11 3l-8 8']],
  check: [['M3 7.4l2.7 2.7L11 4.4']],
  paste: [['M3 3h8v9.5H3zM5.5 1.5h3V4h-3zM5.2 7.5h3.6M5.2 10h3.6']],
  cw: [['M11.5 7a4.5 4.5 0 1 1-1.6-3.4M10.2 1.2v2.6H7.6']],
  ccw: [['M2.5 7a4.5 4.5 0 1 0 1.6-3.4M3.8 1.2v2.6h2.6']],
};
function icon(name, title) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 14 14');
  svg.setAttribute('class', 'ic');
  if (title) svg.append(Object.assign(document.createElementNS(NS, 'title'), {textContent: title}));
  for (const [d, width] of ICONS[name]) {
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    if (width) path.setAttribute('stroke-width', width);
    svg.append(path);
  }
  return svg;
}

const KEY_INDEX = new Map(KEY_ROWS.flatMap(row => row.names.map(name => [name, row])));
const MOD_FN = {LS: ['⇧', 'Shift'], LC: ['⌃', 'Control'], LA: ['⌥', 'Alt / Option'], LG: ['⌘', 'GUI (Command)'],
                RS: ['⇧', '右 Shift'], RC: ['⌃', '右 Control'], RA: ['⌥', '右 Alt'], RG: ['⌘', '右 GUI']};
const LAYER_MODE = {mo: '押している間', to: 'へ切替', tog: 'オン / オフ', sl: '次の 1 キーだけ'};
const hole = n => `‹引数${n + 1}›`;   // まだ決まっていない引数 (定義を単体で表示するとき)

// キーコード 1 つ → キーの絵。記号だけだと分かりにくいキーには名前も添える (⎋ ESC)
function keyCap(name) {
  if (name.startsWith('‹')) return {t: 'key', text: name, ph: true, title: '呼び出すときに指定する引数'};
  const row = KEY_INDEX.get(name);
  const pad = name.match(/^KP_(?:N|NUMBER_)(\d)$/);
  const text = pad ? pad[1] : row?.mark || row?.ch || name.replace(/^(C_A[CL]_|[CK]_)/, '');
  const sym = SYMBOLS.test(text);
  const sub = sym && ['edit', 'nav'].includes(row?.group) &&!/^[←→↑↓]$/.test(text) ? row.names[0] : '';
  return {t: 'key', text, sym, sub, title: row ? `${name} · ${row.desc}` : name};
}

// LC(LS(TAB)) → ⌃ + ⇧ + ⇥ (同時押し)
function keyNode(expr) {
  const mods = [];
  for (let m; (m = expr.match(/^([LR][SCAG])\((.*)\)$/)); expr = m[2])
    mods.push({t: 'key', text: MOD_FN[m[1]][0], sym: true, title: MOD_FN[m[1]][1]});
  const key = keyCap(expr);
  return mods.length ? {t: 'chord', items: [...mods, key]} : key;
}

const bindingList = text => text.replace(/[<>,]/g, ' ').trim().split(/\s+(?=&)/).filter(Boolean);

function definedNode(name) {
  for (const section of ['behaviors', 'macros']) {
    const node = (state.sections?.[section] || []).find(n => n.label === name);
    if (node) return {section, note: node.note || '', props: Object.fromEntries(node.props)};
  }
  return null;
}

// マクロの中身を順にたどる。tap / press / release の切り替えと、引数の受け渡しを解決する
function macroSteps(props, args, depth) {
  const words = (props.bindings || '').replace(/[<>,]/g, ' ').trim().split(/\s+/).filter(Boolean);
  const steps = [], pending = [];
  let mode = 'tap';
  for (let i = 0; i < words.length;) {
    const word = words[i++];
    if (word[0] !== '&') continue;
    const own = [];
    while (i < words.length && words[i][0] !== '&') own.push(words[i++]);
    const name = word.slice(1);
    const pass = name.match(/^macro_param_(\d)to(\d)$/);
    if (/^macro_(tap|press|release)$/.test(name)) mode = name.slice(6);
    else if (name === 'macro_pause_for_release') steps.push({t: 'pause'});
    else if (name === 'macro_wait_time') steps.push({t: 'wait', ms: own[0] || '?'});
    else if (name === 'macro_tap_time') continue;
    else if (pass) pending.push([pass[1] - 1, pass[2] - 1]);
    else {
      const resolved = own.map((value, n) => {
        if (value !== 'MACRO_PLACEHOLDER') return value;
        const hit = pending.findIndex(p => p[1] === n);
        if (hit < 0) return '‹?›';
        const from = pending.splice(hit, 1)[0][0];
        return args[from] ?? hole(from);
      });
      pending.length = 0;   // 引数の受け渡しは直後のバインディングにだけ効く
      const binding = [word, ...resolved].join(' ');
      steps.push({t: 'step', mode, key: binding, node: act(binding, depth + 1)});
    }
  }
  return steps;
}

// behaviors / macros に定義したノード → 図解の木 (props はフォームで編集中の値でもよい)
function defAct(section, props, args = [], depth = 0) {
  const compatible = props.compatible || '';
  const arg = i => args[i] ?? hole(i);
  const parts = bindingList(props.bindings || '');
  const sub = (binding, ...rest) => act([binding || '&kp', ...rest].join(' '), depth + 1);
  if (section === 'macros' || compatible.includes('macro')) return {t: 'macro', steps: macroSteps(props, args, depth)};
  if (compatible.includes('hold-tap')) return {t: 'ht', hold: sub(parts[0], arg(0)), tap: sub(parts[1], arg(1))};
  if (compatible.includes('tap-dance'))
    return {t: 'rows', rows: parts.map((part, n) => [null, `${n + 1} 回押す`, sub(part)])};
  if (compatible.includes('mod-morph')) {
    const mods = [...new Set((props.mods || '').match(/MOD_\w+/g)?.map(m => ENUMS.mods.find(r => r.names[0] === m)?.mark || m))];
    return {t: 'rows', rows: [[null, 'そのまま', sub(parts[0])], [null, `${mods.join(' / ') || '修飾キー'} と一緒に`, sub(parts[1])]]};
  }
  if (compatible.includes('sensor-rotate')) {
    const fixed = !compatible.includes('-var');
    return {t: 'rows', rows: [['cw', '時計回り', fixed ? sub(parts[0]) : sub(parts[0], arg(0))],
                              ['ccw', '反時計回り', fixed ? sub(parts[1]) : sub(parts[1], arg(1))]]};
  }
  if (compatible.includes('sticky-key')) return {t: 'note', item: sub(parts[0], arg(0)), text: '次の 1 キーだけ'};
  return null;
}

// バインディング 1 つ (&kp A、&mt LGUI ESC、&my_macro …) → 図解の木
function act(binding, depth = 0) {
  const [head, ...args] = binding.trim().split(/\s+/);
  const name = head.slice(1);
  const arg = i => args[i] ?? hole(i);
  if (!head.startsWith('&') || !name || depth > 6) return {t: 'ghost', text: binding.trim()};
  if (name === 'kp') return keyNode(arg(0));
  if (name === 'mt') return {t: 'ht', hold: keyNode(arg(0)), tap: keyNode(arg(1))};
  if (name === 'lt') return {t: 'ht', hold: {t: 'layer', mode: 'mo', layer: arg(0)}, tap: keyNode(arg(1))};
  if (LAYER_MODE[name]) return {t: 'layer', mode: name, layer: arg(0)};
  if (name === 'sk') return {t: 'note', item: keyNode(arg(0)), text: '次の 1 キーだけ'};
  if (name === 'kt') return {t: 'note', item: keyNode(arg(0)), text: '押しっぱなしを切替'};
  if (name === 'trans') return {t: 'ghost', text: '▽ 透過 (下のレイヤーのキー)'};
  if (name === 'none') return {t: 'ghost', text: '✕ 何もしない'};
  if (name === 'inc_dec_kp')
    return {t: 'rows', rows: [['cw', '時計回り', keyNode(arg(0))], ['ccw', '反時計回り', keyNode(arg(1))]]};
  if (['mkp', 'mmv', 'msc'].includes(name)) {
    const row = ENUMS[name].find(r => r.names.includes(args[0]));
    const text = !row ? arg(0) : name === 'mkp' ? row.desc.replace(/ \(.*/, '') : (name === 'mmv' ? 'カーソル ' : 'スクロール ') + row.mark;
    return {t: 'mouse', text, title: `${BEHAVIORS[name][1]}: ${args[0] || ''}`};
  }
  const defined = definedNode(name);
  if (defined) return defAct(defined.section, defined.props, args, depth) || {t: 'ghost', text: binding.trim()};
  if (BEHAVIORS[name]) {
    const [title, desc, params] = BEHAVIORS[name];
    const row = ENUMS[params[0]]?.find(r => r.names.includes(args[0]));
    const text = row ? `${row.desc.replace(/ \(.*/, '')}${args[1] !== undefined ? ' ' + args[1] : ''}` : title;
    return {t: 'sys', text: row && name === 'bt' ? 'BT: ' + text : text, title: `${title} · ${desc}`};
  }
  return {t: 'ghost', text: binding.trim()};
}

const joinWith = (items, make) => items.flatMap((item, n) => n ? [make(), item] : [item]);
const nextArrow = () => el('span', {className: 'then'}, icon('next', '次に (前のキーを離してから)'));

function drawStep(step) {
  if (step.t === 'pause') return el('span', {className: 'pause'}, icon('pause'), '離すまで待つ');
  if (step.t === 'wait') return el('span', {className: 'wait', title: 'これ以降、キーとキーの間を空ける時間'}, icon('clock'), `間隔 ${step.ms}ms`);
  if (step.mode === 'press') return el('span', {className: 'press'}, icon('hold', '押したままにする'), draw(step.node));
  if (step.mode === 'release') return el('span', {className: 'release'}, icon('release', '離す'), draw(step.node));
  return draw(step.node);
}

// 押す → … → 離す が対になっている区間は、ひとまとまりの枠で囲む
function drawSteps(steps) {
  const out = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const end = step.mode === 'press' ? steps.findIndex((s, n) => n > i && s.mode === 'release' && s.key === step.key) : -1;
    if (end > 0) {
      const inside = [drawStep(step), ...drawSteps(steps.slice(i + 1, end)), drawStep(steps[end])];
      out.push(el('span', {className: 'holdspan', title: 'この枠の間はキーを押したまま'}, ...joinWith(inside, nextArrow)));
      i = end;
    } else out.push(drawStep(step));
  }
  return out;
}

function draw(node) {
  switch (node.t) {
    case 'key': {
      const cap = el('kbd', {className: 'cap' + (node.sym ? ' sym' : '') + (node.ph ? ' ph' : ''), title: node.title || ''}, node.text);
      if (node.sub) cap.append(el('small', {textContent: node.sub}));
      return cap;
    }
    case 'chord':
      return el('span', {className: 'chord', title: '同時に押す'},
        ...joinWith(node.items.map(draw), () => el('span', {className: 'plus', textContent: '+'})));
    case 'ht':
      return el('span', {className: 'ht'},
        el('span', {className: 'ht-row'}, el('em', {}, icon('tap'), 'タップ'), draw(node.tap)),
        el('span', {className: 'ht-row'}, el('em', {}, icon('hold'), '長押し'), draw(node.hold)));
    case 'rows':
      return el('span', {className: 'ht'}, ...node.rows.map(([mark, label, item]) =>
        el('span', {className: 'ht-row'}, el('em', {}, ...(mark ? [icon(mark)] : []), label), draw(item))));
    case 'layer': {
      const index = Number(node.layer);
      const name = Number.isInteger(index) && state.layers[index] !== undefined ? state.layers[index] : node.layer;
      return el('span', {className: 'lay', title: `レイヤー ${node.layer} (${BEHAVIORS[node.mode][1]})`},
        icon('layer'), name, el('small', {textContent: LAYER_MODE[node.mode]}));
    }
    case 'note': return el('span', {className: 'note'}, draw(node.item), el('small', {textContent: node.text}));
    case 'mouse': return el('span', {className: 'mouse', title: node.title || ''}, icon('mouse'), node.text);
    case 'sys': return el('span', {className: 'sys', title: node.title || ''}, node.text);
    case 'macro': return el('span', {className: 'seq'}, ...joinWith(drawSteps(node.steps), nextArrow));
    default: return el('span', {className: 'ghost', textContent: node.text});
  }
}

const vizOf = make => {
  try {
    return el('span', {className: 'viz'}, draw(make()));
  } catch {
    return el('span', {className: 'viz none'});
  }
};
// バインディング (複数なら順に並べる) の図解
function viz(text) {
  const parts = bindingList(String(text || ''));
  if (!parts.length) return el('span', {className: 'viz none'});
  return parts.length === 1 ? vizOf(() => act(parts[0]))
    : el('span', {className: 'viz'}, ...parts.map(part => vizOf(() => act(part)).firstChild).filter(Boolean));
}

// その位置のキーを表す絵 (ベースレイヤーでタップしたときのキー)
function baseCap(pos) {
  const binding = state.bindings?.[0]?.[pos];
  const last = binding?.split(' ').slice(1).pop();
  if (last && /^[A-Z]/.test(last) && /^&(kp|mt|lt)$|_/.test(binding.split(' ')[0])) {
    const node = keyNode(last);
    return draw({...(node.t === 'chord' ? node.items[node.items.length - 1] : node), sub: ''});
  }
  return el('kbd', {className: 'cap', textContent: pos});
}
