// 確認のポップアップ。

import {el} from './dom.js';

// 選択肢つきのポップアップ。押したボタンの値を返す (Esc / 外側をクリック → null)
export function choiceBox(title, content, buttons) {
  return new Promise(resolve => {
    const done = answer => { shade.remove(); resolve(answer); };
    const made = buttons.map(([label, value, className = '']) => el('button', {className, textContent: label, onclick: () => done(value)}));
    const shade = el('div', {className: 'shade', onclick: e => { if (e.target === shade) done(null); }},
      el('div', {className: 'dialog', role: 'dialog'}, el('div', {className: 'title', textContent: title}), ...content,
        el('div', {className: 'buttons'}, ...made)));
    shade.onkeydown = e => {
      e.stopPropagation();
      if (e.key === 'Escape') done(null);
    };
    document.body.append(shade);
    made[0].focus();
  });
}

export const confirmBox = (title, ...content) => choiceBox(title, content, [['OK', true, 'primary'], ['キャンセル', false]]);
