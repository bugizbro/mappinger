// 確認のポップアップ。

import {el} from './dom.js';

// 選択肢つきのポップアップ。押したボタンの値を返す (Esc / 外側をクリック → null)
export function choiceBox(title, content, buttons) {
  return new Promise(resolve => {
    const before = document.activeElement;   // 閉じたら、開く前の場所にフォーカスを戻す (Esc / Enter が効き続けるように)
    const done = answer => {
      shade.remove();
      if (before?.isConnected) before.focus?.();
      resolve(answer);
    };
    const made = buttons.map(([label, value, className = '']) => el('button', {className, textContent: label, onclick: () => done(value)}));
    const shade = el('div', {className: 'shade', onclick: e => { if (e.target === shade) done(null); }},
      el('div', {className: 'dialog', role: 'dialog', ariaModal: 'true', tabIndex: -1}, el('div', {className: 'title', textContent: title}), ...content,
        el('div', {className: 'buttons'}, ...made)));
    shade.onkeydown = e => {
      e.stopPropagation();
      if (e.key === 'Escape') done(null);
      if (e.key === 'Tab') {   // フォーカスをポップアップの中で回す (後ろの編集画面へ出さない)
        e.preventDefault();
        const at = made.indexOf(document.activeElement);
        const next = at < 0 ? (e.shiftKey ? made.length - 1 : 0) : (at + (e.shiftKey ? -1 : 1) + made.length) % made.length;
        made[next].focus();
      }
    };
    document.body.append(shade);
    made[0].focus();
  });
}

export const confirmBox = (title, ...content) => choiceBox(title, content, [['OK', true, 'primary'], ['キャンセル', false]]);
