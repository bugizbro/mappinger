// 右パネルの幅とレイヤー一覧 (縦タブ) の開閉。

import {$, icon} from './dom.js';
import {acClose} from './popup.js';

// 右パネルの幅 (全体に対する割合) を境目のドラッグで変える。ダブルクリックで 7:3 に戻す
export const split = $('split'), mainEl = document.querySelector('main');

export let sideRatio = +localStorage.getItem('side') || 0.3;   // 右パネルの幅 (既定は 7:3)

export let railOpen = localStorage.getItem('rail') === 'open';

export const mainWidth = () => {
  const pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  return mainEl.getBoundingClientRect().width - pad * 2 - 16;
};

export function layoutSide() {
  let side = Math.max(0.18, Math.min(0.7, sideRatio));
  // レイヤー一覧を開いているあいだは、そのぶん右パネルを詰めてキー配置の幅を保つ
  // (ただし右パネルが狭くなりすぎないよう、340px は残す)
  if (railOpen && mainWidth() > 0) side = Math.max(Math.min(side, 340 / mainWidth()), side - 190 / mainWidth());
  mainEl.style.gridTemplateColumns = `minmax(0, ${1 - side}fr) 16px minmax(0, ${side}fr)`;
}

export function setRail(open) {
  railOpen = open;
  localStorage.setItem('rail', open ? 'open' : 'closed');
  $('rail').hidden = !open;
  $('rail-toggle').classList.toggle('on', open);
  layoutSide();
}

$('rail-toggle').append(icon('menu'));

$('rail-toggle').onclick = () => setRail(!railOpen);

setRail(railOpen);

addEventListener('resize', layoutSide);

split.onpointerdown = e => {
  split.setPointerCapture(e.pointerId);
  split.classList.add('drag');
  acClose();
};

split.onpointermove = e => {
  if (!split.classList.contains('drag')) return;
  const box = mainEl.getBoundingClientRect(), pad = parseFloat(getComputedStyle(mainEl).paddingRight);
  // レイヤー一覧のぶん詰めて表示しているので、保存する割合には足し戻す
  const shown = (box.right - pad - e.clientX - 8) / mainWidth();
  sideRatio = Math.max(0.18, Math.min(0.7, shown + (railOpen ? 190 / mainWidth() : 0)));
  localStorage.setItem('side', sideRatio);
  layoutSide();
};

split.onpointerup = split.onpointercancel = () => split.classList.remove('drag');

split.ondblclick = () => { localStorage.removeItem('side'); sideRatio = 0.3; layoutSide(); };
