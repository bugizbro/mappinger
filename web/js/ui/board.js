// キーボードの図を SVG で組み立てる。

import {SYMBOLS} from '../core/zmk.js';
import {state} from '../core/store.js';
import {act, bindingList, kindOf, layerIndex, layerLabel, legendOf, shortText} from '../core/binding.js';
import {map, svgEl} from './dom.js';

// ---- キーボードの図 ----
// 物理レイアウト (state.layout) と各レイヤーのバインディングから、SVG の図を組み立てる。
// レイヤーごとに g.layer-N を作り、表示するレイヤーだけを見せる (showLayer)。

// 図の寸法。SVG の座標での値で、図そのものは表示する幅に合わせて伸び縮みする
// (色・線・文字の大きさは style.css の「キーボード図」にある)
export const UNIT = 56;               // キー 1 個分の幅
const KEY_GAP = 4;                    // キーどうしのすき間
const KEY_RADIUS = 6;                 // キーの角丸
const HOLD_INSET = 9;                 // 長押しの文字を、キーの下端からどれだけ上に置くか
export const LEGEND_MAX = UNIT - 8;   // キーの文字の幅の上限 (これより長い文字は詰める)
const COMBO = {w: 32, h: 26, radius: 6, textMax: 26};   // コンボの札と、その文字の幅の上限

// レイアウト上のキーの中心 (回転を反映した位置)
export function keyCenter(k) {
  const cx = (k.x + k.w / 2) * UNIT, cy = (k.y + k.h / 2) * UNIT;
  if (!k.r) return [cx, cy];
  const ox = (k.rx ?? k.x + k.w / 2) * UNIT, oy = (k.ry ?? k.y + k.h / 2) * UNIT;
  const rad = k.r * Math.PI / 180, dx = cx - ox, dy = cy - oy;
  return [ox + dx * Math.cos(rad) - dy * Math.sin(rad), oy + dx * Math.sin(rad) + dy * Math.cos(rad)];
}

export function drawBoard() {
  const layout = state.layout || [];
  const legends = state.bindings.map(keys => keys.map(legendOf));
  const centers = layout.map(keyCenter);
  const legendText = (text, cls, layer) => {
    const node = svgEl('text', {class: cls + (SYMBOLS.test(text) ? ' sym' : '')}, text);
    // レイヤー名はクリックでそのレイヤーへ移動できる
    return layer == null ? node : svgEl('a', {href: '#' + encodeURIComponent(layerLabel(layer))}, node);
  };

  const svg = svgEl('svg', {class: 'keymap'});
  state.layers.forEach((name, index) => {
    const group = svgEl('g', {class: `layer-${index}`, transform: 'translate(0,0)'});
    // このレイヤーを出している (押している間だけ有効にする) キー
    const held = new Set();
    legends.forEach(keys => keys.forEach((legend, pos) => {
      const layer = legend.holdLayer ?? (legend.mode === 'mo' ? legend.tapLayer : null);
      if (layer != null && layerIndex(layer) === index) held.add(pos);
    }));
    layout.forEach((k, pos) => {
      const binding = state.bindings[index][pos];
      if (binding === undefined) return;
      const legend = legends[index][pos];
      const [w, h] = [k.w * UNIT - KEY_GAP, k.h * UNIT - KEY_GAP];
      const turn = k.r ? `rotate(${k.r} ${(k.rx ?? k.x + k.w / 2) * UNIT} ${(k.ry ?? k.y + k.h / 2) * UNIT}) ` : '';
      const key = svgEl('g', {
        class: `key keypos-${pos} b-${kindOf(binding)}`,
        transform: `${turn}translate(${(k.x + k.w / 2) * UNIT} ${(k.y + k.h / 2) * UNIT})`,
      }, svgEl('rect', {class: held.has(pos) ? 'key held' : 'key', x: -w / 2, y: -h / 2, width: w, height: h, rx: KEY_RADIUS}));
      if (legend.tap) key.append(legendText(legend.tap, 'key tap' + (legend.faint ? ' trans' : ''), legend.tapLayer));
      if (legend.hold) key.append(Object.assign(legendText(legend.hold, 'key hold', legend.holdLayer)));
      key.querySelector('text.hold')?.setAttribute('y', h / 2 - HOLD_INSET);
      group.append(key);
    });
    // コンボ: 同時に押すキーの真ん中に、出力を書いた札を置く
    state.combos.forEach((combo, i) => {
      if (!combo.layers.includes(name)) return;
      const points = combo.positions.map(pos => centers[pos]).filter(Boolean);
      if (!points.length) return;
      const cx = points.reduce((sum, p) => sum + p[0], 0) / points.length;
      const cy = points.reduce((sum, p) => sum + p[1], 0) / points.length;
      const box = svgEl('g', {class: `combo combopos-${i}`});
      // キーが離れているときは、どのキーの組み合わせか分かるよう線で結ぶ
      if (points.some(([x, y]) => Math.hypot(x - cx, y - cy) > UNIT * 0.9))
        box.append(svgEl('path', {class: 'combo', d: points.map(([x, y]) => `M${cx} ${cy}L${x} ${y}`).join('')}));
      let label = '';
      try {
        label = shortText(act(bindingList(combo.raw)[0] || '')) || (combo.raw.split(' ')[0] || '').slice(1);
      } catch {}
      const text = svgEl('text', {class: 'combo' + (SYMBOLS.test(label) ? ' sym' : ''), x: cx, y: cy}, label);
      if ([...label].length > 3) {
        text.setAttribute('textLength', COMBO.textMax);
        text.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      }
      box.append(svgEl('rect', {class: 'combo', x: cx - COMBO.w / 2, y: cy - COMBO.h / 2, width: COMBO.w, height: COMBO.h, rx: COMBO.radius}), text);
      group.append(box);
    });
    svg.append(group);
  });
  map.replaceChildren(svg);
}
