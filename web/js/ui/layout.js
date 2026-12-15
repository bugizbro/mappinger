// 右パネルの幅とレイヤー一覧 (縦タブ) の開閉。

import {$, icon} from './dom.js';
import {acClose} from './popup.js';

// 右パネルの幅 (全体に対する割合) を境目のドラッグで変える。ダブルクリックで 7:3 に戻す
export const split = $('split'), mainEl = document.querySelector('main');

export let sideRatio = +localStorage.getItem('side') || 0.3;   // 右パネルの幅 (既定は 7:3)

export let railOpen = localStorage.getItem('rail') === 'open';

// 幅そのものは style.css が決める。ここでは割合 (--side) と、レイヤー一覧の開閉 (.rail-open) だけを伝える
const cssPx = name => parseFloat(getComputedStyle(mainEl).getPropertyValue(name));

// 左右のパネルに分けられる幅 (境目を除く)
export const mainWidth = () => {
  const pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  return mainEl.getBoundingClientRect().width - pad * 2 - cssPx('--split-w');
};

// レイヤー一覧を開いているあいだ、右パネルを詰めている幅 (全体に対する割合)
const railShare = () => railOpen ? (cssPx('--rail-w') + cssPx('--rail-gap')) / mainWidth() : 0;

export function layoutSide() {
  mainEl.style.setProperty('--side', Math.max(0.18, Math.min(0.7, sideRatio)));
}

export function setRail(open) {
  railOpen = open;
  localStorage.setItem('rail', open ? 'open' : 'closed');
  $('rail').hidden = !open;
  $('rail-toggle').classList.toggle('on', open);
  mainEl.classList.toggle('rail-open', open);
}

$('rail-toggle').append(icon('menu'));

$('rail-toggle').onclick = () => setRail(!railOpen);

setRail(railOpen);

layoutSide();

split.onpointerdown = e => {
  split.setPointerCapture(e.pointerId);
  split.classList.add('drag');
  acClose();
};

split.onpointermove = e => {
  if (!split.classList.contains('drag')) return;
  const box = mainEl.getBoundingClientRect(), pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  // レイヤー一覧のぶん詰めて表示しているので、保存する割合には足し戻す
  const shown = (box.right - pad - e.clientX - cssPx('--split-w') / 2) / mainWidth();
  sideRatio = Math.max(0.18, Math.min(0.7, shown + railShare()));
  localStorage.setItem('side', sideRatio);
  layoutSide();
};

split.onpointerup = split.onpointercancel = () => split.classList.remove('drag');

split.ondblclick = () => { localStorage.removeItem('side'); sideRatio = 0.3; layoutSide(); };
