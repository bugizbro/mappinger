// 動作の図解: core/binding.js が作った木を、キーの絵として描く。

import {BEHAVIORS, ENUMS, LAYER_MODE} from '../core/zmk.js';
import {state} from '../core/store.js';
import {act, bindingList, keyNode} from '../core/binding.js';
import {$, el, icon} from './dom.js';

export function keyChips(positions, output) {
  const box = el('span', {className: 'keys'});
  const caps = positions.map(baseCap);
  box.append(caps.length > 1
    ? el('span', {className: 'chord', title: '同時に押す'}, ...joinWith(caps, () => el('span', {className: 'plus', textContent: '+'})))
    : caps[0] || '');
  if (output !== undefined) box.append(el('span', {className: 'arrow'}, icon('gives', 'を同時に押すと')), output);
  return box;
}

export const joinWith = (items, make) => items.flatMap((item, n) => n ? [make(), item] : [item]);

export const nextArrow = () => el('span', {className: 'then'}, icon('next', '次に (前のキーを離してから)'));

export function drawStep(step) {
  if (step.t === 'pause') return el('span', {className: 'pause'}, icon('pause'), '離すまで待つ');
  if (step.t === 'wait') return el('span', {className: 'wait', title: 'これ以降、キーとキーの間を空ける時間'}, icon('clock'), `間隔 ${step.ms}ms`);
  if (step.mode === 'press') return el('span', {className: 'press'}, icon('hold', '押したままにする'), draw(step.node));
  if (step.mode === 'release') return el('span', {className: 'release'}, icon('release', '離す'), draw(step.node));
  return draw(step.node);
}

// 押す → … → 離す が対になっている区間は、ひとまとまりの枠で囲む
export function drawSteps(steps) {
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

export function draw(node) {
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

export const vizOf = make => {
  try {
    return el('span', {className: 'viz'}, draw(make()));
  } catch {
    return el('span', {className: 'viz none'});
  }
};

// バインディング (複数なら順に並べる) の図解
export function viz(text) {
  const parts = bindingList(String(text || ''));
  if (!parts.length) return el('span', {className: 'viz none'});
  return parts.length === 1 ? vizOf(() => act(parts[0]))
    : el('span', {className: 'viz'}, ...parts.map(part => vizOf(() => act(part)).firstChild).filter(Boolean));
}

// その位置のキーを表す絵 (ベースレイヤーでタップしたときのキー)
export function baseCap(pos) {
  const binding = state.bindings?.[0]?.[pos];
  const last = binding?.split(' ').slice(1).pop();
  if (last && /^[A-Z]/.test(last) && /^&(kp|mt|lt)$|_/.test(binding.split(' ')[0])) {
    const node = keyNode(last);
    return draw({...(node.t === 'chord' ? node.items[node.items.length - 1] : node), sub: ''});
  }
  return el('kbd', {className: 'cap', textContent: pos});
}

// 引数 1 つ分の絵 (種類に合わせて描き分ける)
export function slotValue(type, value) {
  if (!value) return el('span', {className: 'ghost', textContent: '未設定'});
  if (type === 'layer') {
    const known = state.layers[Number(value)] !== undefined && /^\d+$/.test(value);
    return el('span', {className: 'lay'}, icon('layer'), known ? state.layers[value] : value,
      el('small', {textContent: known ? `レイヤー ${value}` : ''}));
  }
  if (['mkp', 'mmv', 'msc'].includes(type)) return draw(act(`&${type} ${value}`));
  if (type === 'keycode' || type === 'mod' || type === 'any') return draw(keyNode(value));
  const row = ENUMS[type]?.find(r => r.names.includes(value));
  return el('span', {className: 'sys', textContent: row ? row.desc.replace(/ \(.*/, '') : value});
}
