// 編集フォームの決まりごと: ノードの種類ごとにどの設定が使えるか、それぞれどんな入力欄にするか、
// バインディングの並びをどう書き戻すか。画面 (DOM) には触らない。

import {CELLS, cellsFor, FIELD_SHAPE, FIELD_TYPES, isCells, NODE_PROPS, PROPS} from './zmk.js';

// そのノードで使えるプロパティの一覧 (種類が分からなければ null)
//   section: keymap / combos / macros / behaviors / conditional_layers、compatible: ノードの compatible の値
export function knownPropsFor(section, compatible) {
  if (PROPS[section]) return PROPS[section];
  const kind = Object.keys(PROPS).find(key => compatible.includes('behavior-' + key));
  return kind ? PROPS[kind] : null;
}

// プロパティ 1 つを、どんな入力欄で編集するか
//   type: number / flag / enum / layer / layers / mods / string / numbers / bindings / positions / hidden / raw
export function fieldInfoFor(section, compatible, name, value) {
  const known = (knownPropsFor(section, compatible) || NODE_PROPS).find(([n]) => n === name);
  let type = FIELD_TYPES[name];
  if (type === 'positions' && section !== 'combos') type = 'numbers';
  if (isCells(name) && cellsFor(compatible) !== undefined) type = 'hidden';   // 種類から決まるので入力欄は出さない
  if (!type && known) type = known[1] === '' ? 'flag' : /^<\d+>$/.test(known[1]) ? 'number' : 'raw';
  if (!type) type = /^<\s*\d+\s*>$/.test(value) ? 'number' : 'raw';
  // その入力欄で扱えない書き方の値は、壊さないよう生の文字列のまま編集する
  if (value && FIELD_SHAPE[type] && !FIELD_SHAPE[type].test(value)) type = 'raw';
  return {type, desc: (known?.[2] || '').replace(' (フラグ)', ''), fallback: known?.[1] || ''};
}

// 種類に合わせた、引数の数のプロパティ ([名前, 値])。種類から決まらないときは null
export function cellsProp(compatible) {
  const cells = cellsFor(compatible);
  if (cells === undefined) return null;
  return [compatible.includes('sensor-rotate') ? '#sensor-binding-cells' : '#binding-cells', `<${cells}>`];
}

// bindings に並べるものの決まり
//   fixed: 数が決まっているときの各行の見出し / bare: 引数なしで behavior だけ書く /
//   macro: マクロの中 (制御用のバインディングも並ぶ) / join: 書き戻すときのまとめ方 / label: 行の見出し
export function bindingRulesFor(section, compatible, name) {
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

// バインディングの並びを、プロパティの値 (`<&kp A>, <&kp B>` など) に書き戻す。
// 1 つも無ければ空文字 (= そのプロパティは書かない)
export function joinBindings(rules, items) {
  let tidy = items.map(item => item.trim().replace(/\s+/g, ' '));
  if (rules.fixed) {
    // 並び順に意味があるので、途中の空欄は詰めずに埋める (詰めると「タップ」が「長押し」の位置にずれる)
    const last = tidy.findLastIndex(Boolean);
    tidy = tidy.map((item, i) => item || (i < last ? (rules.bare ? '&kp' : '&none') : ''));
  }
  const live = tidy.filter(Boolean);
  if (!live.length) return '';
  const cells = live.map(item => `<${item}>`);
  if (rules.join === 'cell') return `<${live.join(' ')}>`;       // 1 つの <> にまとめる
  if (rules.join !== 'macro') return cells.join(', ');            // 1 つずつ <> に入れる
  return live.join(' ').length <= 44 ? `<${live.join(' ')}>` : cells.join(',\n');   // マクロ: 短ければ 1 行、長ければ 1 行に 1 つ
}

// 入力欄の中身 → プロパティの値。空なら空文字 (= そのプロパティは書かない)
// devicetree として正しい形だけを書く (FIELD_SHAPE に合わない値は、次に開いたとき専用の入力欄で扱えなくなる)
export const formatValue = {
  // 0 以上の整数にそろえる (1.5 → 1、1e3 → 1000、-1 → 0)。セルは 32 ビットまで
  number: text => {
    const n = text.trim() === '' ? NaN : Number(text);
    return Number.isNaN(n) ? '' : `<${Math.min(Math.max(Math.trunc(n), 0), 0xFFFFFFFF)}>`;
  },
  // 数字以外 (カンマなど) は区切りとして扱う
  numbers: text => { const found = text.match(/\d+/g); return found ? `<${found.join(' ')}>` : ''; },
  // " は書けない。末尾の \ は閉じる " を打ち消してしまうので落とす
  string: text => {
    const clean = text.replace(/"/g, '').replace(/^((?:[^\\]|\\.)*)\\$/, '$1');
    return clean.trim() ? `"${clean}"` : '';
  },
  layers: picked => picked.length ? `<${picked.join(' ')}>` : '',
  mods: picked => picked.length ? `<(${picked.join('|')})>` : '',
};

export {CELLS};
