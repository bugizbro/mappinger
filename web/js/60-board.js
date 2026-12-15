// ---- キーボードの図 ----
// 物理レイアウト (state.layout) と各レイヤーのバインディングから、SVG の図を組み立てる。
// レイヤーごとに g.layer-N を作り、表示するレイヤーだけを見せる (showLayer)。

const UNIT = 56;   // キー 1 個分の幅 (px)
const svgEl = (tag, attrs = {}, ...kids) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...kids);
  return node;
};
const layerLabel = layer => state.layers[Number(layer)] ?? String(layer);

// 図解の木 → キーに書く短い文字 (書けなければ空文字)
function shortText(node) {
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
      const joined = keys.join('');
      return keys.length && [...joined].length <= 6 ? joined : '';
    }
    default: return '';
  }
}

// バインディング → キーに書く文字。tap: 中央、hold: 下 (長押し)、〜Layer: クリックで移動できるレイヤー
function legendOf(binding) {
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

// レイアウト上のキーの中心 (回転を反映した位置)
function keyCenter(k) {
  const cx = (k.x + k.w / 2) * UNIT, cy = (k.y + k.h / 2) * UNIT;
  if (!k.r) return [cx, cy];
  const ox = (k.rx ?? k.x + k.w / 2) * UNIT, oy = (k.ry ?? k.y + k.h / 2) * UNIT;
  const rad = k.r * Math.PI / 180, dx = cx - ox, dy = cy - oy;
  return [ox + dx * Math.cos(rad) - dy * Math.sin(rad), oy + dx * Math.sin(rad) + dy * Math.cos(rad)];
}

function drawBoard() {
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
      if (layer != null && Number(layer) === index) held.add(pos);
    }));
    layout.forEach((k, pos) => {
      const binding = state.bindings[index][pos];
      if (binding === undefined) return;
      const legend = legends[index][pos];
      const [w, h] = [k.w * UNIT - 4, k.h * UNIT - 4];
      const turn = k.r ? `rotate(${k.r} ${(k.rx ?? k.x + k.w / 2) * UNIT} ${(k.ry ?? k.y + k.h / 2) * UNIT}) ` : '';
      const key = svgEl('g', {
        class: `key keypos-${pos} b-${kindOf(binding)}`,
        transform: `${turn}translate(${(k.x + k.w / 2) * UNIT} ${(k.y + k.h / 2) * UNIT})`,
      }, svgEl('rect', {class: held.has(pos) ? 'key held' : 'key', x: -w / 2, y: -h / 2, width: w, height: h, rx: 6}));
      if (legend.tap) key.append(legendText(legend.tap, 'key tap' + (legend.faint ? ' trans' : ''), legend.tapLayer));
      if (legend.hold) key.append(Object.assign(legendText(legend.hold, 'key hold', legend.holdLayer)));
      key.querySelector('text.hold')?.setAttribute('y', h / 2 - 9);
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
        text.setAttribute('textLength', 26);
        text.setAttribute('lengthAdjust', 'spacingAndGlyphs');
      }
      box.append(svgEl('rect', {class: 'combo', x: cx - 16, y: cy - 13, width: 32, height: 26, rx: 6}), text);
      group.append(box);
    });
    svg.append(group);
  });
  map.replaceChildren(svg);
}
