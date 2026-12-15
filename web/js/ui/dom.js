// 画面の土台: 要素の取得と生成、アイコン。

export const $ = id => document.getElementById(id);

export const map = $('map'), editor = $('editor'), browser = $('browser'), list = $('list');

export const statusEl = $('status'), errorEl = $('error'), info = $('info');

export const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};

export const layerGroups = () => [...map.querySelectorAll('g[class^="layer-"]')];

export const layerOf = node => node.closest('g[class^="layer-"]');

export const numberIn = (node, prefix) => +node.getAttribute('class').match(new RegExp(prefix + '-(\\d+)'))[1];

export const fit = area => { area.rows = Math.min(12, area.value.split('\n').length); };

// 日本語などの変換中のキー入力か。Safari は変換を確定する Enter を、変換が終わったあとに
// isComposing = false・keyCode 229 で知らせてくるので、両方を見る
export const composing = e => e.isComposing || e.keyCode === 229;

// ---- 動作の図解 ----
// バインディングを「何がどの順で押されるか」の木にして、アイコンで描く。
//   同時に押すもの (LG(V)、コンボ) は + でつないで 1 つの枠に入れる
//   順番に押すもの (マクロのタップ) は → でつなぐ
//   押したままにする区間 (macro_press 〜 macro_release) は下側の枠で囲む

export const ICONS = {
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

export function icon(name, title) {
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

export const svgEl = (tag, attrs = {}, ...kids) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
  node.append(...kids);
  return node;
};
