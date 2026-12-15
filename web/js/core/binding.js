// バインディングの解釈: 「&kp A」「&my_macro X」のような文字列を、何がどの順で押されるかの木に直す。
// 画面 (DOM) には触らないので、Node でそのままテストできる。

import {BEHAVIORS, ENUMS, KEY_INDEX, LAYER_MODE, MACRO_CONTROLS, MOD_FN, SYMBOLS} from './zmk.js';
import {state} from './store.js';

// バインディングの種類 (色分け用)
export function kindOf(binding) {
  const [head, ...args] = binding.split(' ');
  const name = head.slice(1);
  if (name === 'trans' || name === 'none') return name;
  for (const section of ['macros', 'behaviors']) {
    const node = state.sections[section].find(n => n.label === name);
    if (!node) continue;
    const props = Object.fromEntries(node.props);
    const inner = props.bindings || '';
    if (/&(mkp|mmv|msc)\b/.test(inner)) return 'mouse';
    if (section === 'macros') return 'macro';
    // 1 つ目のバインディングで決める (<&kp>, <&mo> でも <&kp &mo> でも同じ結果にする)
    if (/^&(mo|lt|to|tog|sl)\b/.test(bindingList(inner)[0] || '')) return 'layer';
    return (props.compatible || '').includes('hold-tap') ? 'mod' : 'macro';
  }
  if (['mo', 'lt', 'to', 'tog', 'sl'].includes(name)) return 'layer';
  if (['mt', 'sk'].includes(name)) return 'mod';
  if (['mkp', 'mmv', 'msc'].includes(name)) return 'mouse';
  if (['bt', 'out', 'bootloader', 'sys_reset', 'soft_off', 'studio_unlock', 'ext_power'].includes(name)) return 'system';
  if (name !== 'kp') return 'macro';
  const modifier = /^[LR](SHIFT|SHFT|CTRL|ALT|GUI|WIN|CMD|META)$|^(LEFT|RIGHT)_(SHIFT|CONTROL|ALT|GUI|WIN|COMMAND|META)$/;
  return modifier.test(args[0]) ? 'mod' : 'key';
}

export const hole = n => `‹引数${n + 1}›`;   // まだ決まっていない引数 (定義を単体で表示するとき)

// キーコード 1 つ → キーの絵。記号だけだと分かりにくいキーには名前も添える (⎋ ESC)
export function keyCap(name) {
  if (name.startsWith('‹')) return {t: 'key', text: name, ph: true, title: '呼び出すときに指定する引数'};
  const row = KEY_INDEX.get(name);
  const pad = name.match(/^KP_(?:N|NUMBER_)(\d)$/);
  const text = pad ? pad[1] : row?.mark || row?.ch || name.replace(/^(C_A[CL]_|[CK]_)/, '');
  const sym = SYMBOLS.test(text);
  const sub = sym && ['edit', 'nav'].includes(row?.group) &&!/^[←→↑↓]$/.test(text) ? row.names[0] : '';
  return {t: 'key', text, sym, sub, title: row ? `${name} · ${row.desc}` : name};
}

// LC(LS(TAB)) → ⌃ + ⇧ + ⇥ (同時押し)
export function keyNode(expr) {
  const mods = [];
  for (let m; (m = expr.match(/^([LR][SCAG])\((.*)\)$/)); expr = m[2])
    mods.push({t: 'key', text: MOD_FN[m[1]][0], sym: true, title: MOD_FN[m[1]][1]});
  const key = keyCap(expr);
  return mods.length ? {t: 'chord', items: [...mods, key]} : key;
}

export const bindingList = text => text.replace(/[<>,]/g, ' ').trim().split(/\s+(?=&)/).filter(Boolean);

export function definedNode(name) {
  for (const section of ['behaviors', 'macros']) {
    const node = (state.sections?.[section] || []).find(n => n.label === name);
    if (node) return {section, note: node.note || '', props: Object.fromEntries(node.props)};
  }
  return null;
}

// マクロの中身を順にたどる。tap / press / release の切り替えと、引数の受け渡しを解決する
export function macroSteps(props, args, depth) {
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
export function defAct(section, props, args = [], depth = 0) {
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
export function act(binding, depth = 0) {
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

// behavior の引数の種類。マクロや hold-tap は中身から割り出す
// (&lt_to_layer_0 → レイヤー, キーコード / &mkp_to0 → マウスボタン)
export function paramsOf(name, depth = 0) {
  if (BEHAVIORS[name]) return BEHAVIORS[name][2];
  if (MACRO_CONTROLS[name]) return MACRO_CONTROLS[name][1];
  for (const section of ['macros', 'behaviors']) {
    const node = (state.sections?.[section] || []).find(n => n.label === name);
    if (!node) continue;
    const props = Object.fromEntries(node.props);
    const compatible = props.compatible || '';
    // 引数の数。エンコーダー用 (sensor-rotate) は #sensor-binding-cells に書く
    const cells = props['#binding-cells'] ?? props['#sensor-binding-cells'] ?? '';
    const types = Array(+cells.replace(/\D/g, '') || 0).fill('any');
    const words = (props.bindings || '').match(/&\w+|[\w()]+/g) || [];
    if (depth > 4) return types;
    if (/hold-tap|sticky-key|sensor-rotate/.test(compatible)) {
      words.filter(w => w[0] === '&').slice(0, types.length).forEach((w, i) => {
        types[i] = paramsOf(w.slice(1), depth + 1)?.[0] || 'any';
      });
    } else if (compatible.includes('macro')) {
      const pending = [];   // [マクロの引数, 渡す先の引数]
      let current = null, arg = 0;
      for (const w of words) {
        const pass = w.match(/^&macro_param_(\d)to(\d)$/);
        if (pass) pending.push([pass[1] - 1, pass[2] - 1]);
        else if (w[0] !== '&') {
          const hit = w === 'MACRO_PLACEHOLDER' && current ? pending.findIndex(p => p[1] === arg) : -1;
          if (hit >= 0) {
            const [from] = pending.splice(hit, 1)[0];
            if (from < types.length) types[from] = paramsOf(current, depth + 1)?.[arg] || 'any';
          }
          arg++;
        } else if (!MACRO_CONTROLS[w.slice(1)]) { current = w.slice(1); arg = 0; }
      }
    }
    return types;
  }
  return null;   // 知らない behavior
}

// 引数がタップ / 長押しのどちらに当たるか
export function slotRoles(name) {
  const holdTap = name === 'mt' || name === 'lt' || (definedNode(name)?.props.compatible || '').includes('hold-tap');
  if (holdTap) return [['hold', '長押し'], ['tap', 'タップ']];
  return name === 'inc_dec_kp' ? [['cw', '時計回り'], ['ccw', '反時計回り']] : [];
}

export const tokensOf = text => [...text.matchAll(/\S+/g)].map(m => ({text: m[0], from: m.index, to: m.index + m[0].length}));

// レイヤーの引数 (番号か、#define した名前) → レイヤー番号。分からなければ NaN
export const layerIndex = layer => /^\d+$/.test(String(layer)) ? Number(layer) : state.defines?.[layer] ?? NaN;
export const layerLabel = layer => state.layers[layerIndex(layer)] ?? String(layer);

// 図解の木 → キーに書く短い文字 (書けなければ空文字)
export function shortText(node) {
  switch (node?.t) {
    case 'key': return node.ph ? '' : node.text;
    case 'chord': return node.items.map(shortText).join('');
    case 'layer': return layerLabel(node.layer);
    case 'mouse': case 'sys': return node.text;
    case 'note': return shortText(node.item);
    case 'macro': {
      // 押されるキーを順に並べる (レイヤー切替や「離す」は文字にしない)
      const keys = node.steps.filter(step => step.t === 'step' && step.mode !== 'release' && step.node.t !== 'layer')
        .map(step => shortText(step.node));
      // 括弧のペアなど、最後にカーソルを戻すだけの矢印は書かない (「()←」ではなく「()」)
      if (keys.length > 2 && /^[←→↑↓]$/.test(keys.at(-1))) keys.pop();
      const joined = keys.join('');
      return keys.length && [...joined].length <= 6 ? joined : '';
    }
    default: return '';
  }
}

// バインディング → キーに書く文字。tap: 中央、hold: 下 (長押し)、〜Layer: クリックで移動できるレイヤー
export function legendOf(binding) {
  const [head, ...args] = binding.split(' ');
  if (head === '&trans') return {tap: '▽', faint: true};
  if (head === '&none') return {tap: ''};
  let node;
  try {
    node = act(binding);
  } catch {
    node = {t: 'ghost'};
  }
  const fallback = () => args.length ? args.map(arg => keyCap(arg).text).join(' ') : head.slice(1);
  if (node.t === 'ht')
    return {tap: shortText(node.tap) || fallback(), hold: shortText(node.hold), holdLayer: node.hold.t === 'layer' ? node.hold.layer : null};
  if (node.t === 'layer') return {tap: shortText(node), tapLayer: node.layer, mode: node.mode};
  return {tap: shortText(node) || fallback()};
}
