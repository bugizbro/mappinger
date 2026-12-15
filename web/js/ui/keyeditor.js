// キー 1 つの編集画面と、コピー・ペースト。

import {bindingList, definedNode, paramsOf, slotRoles, tokensOf} from '../core/binding.js';
import {bindingContext} from '../core/complete.js';
import {state} from '../core/store.js';
import {BEHAVIORS, PARAM_LABEL} from '../core/zmk.js';
import {confirmBox} from './dialog.js';
import {editor, el, icon} from './dom.js';
import {finishEditor, markDirty, notice, startEditor} from './editor.js';
import {acClose, complete, pickToken} from './popup.js';
import {app} from './session.js';
import {baseCap, slotValue, viz} from './viz.js';

// キーの動作を、クリックして変えられる枠として描く
export function drawSlots() {
  const text = app.edit.input.value;
  const tokens = tokensOf(text);
  const head = tokens[0]?.text || '';
  const name = head.startsWith('&') ? head.slice(1) : '';
  let params = (name && paramsOf(name)) || [];
  if (name === 'bt' && tokens[1] && !/^BT_(SEL|DISC)$/.test(tokens[1].text)) params = ['bt'];
  const roles = slotRoles(name);
  const defined = definedNode(name);
  const about = BEHAVIORS[name] ? `${BEHAVIORS[name][0]} · ${BEHAVIORS[name][1]}`
    : defined ? defined.note || 'このキーマップで定義した動作' : name ? '知らない動作です' : '';
  const slot = (n, label, ...content) => el('button', {type: 'button', className: 'slot',
    onclick: () => pickToken(n, app.edit.input, i => app.edit.slots.children[i])},
    label, el('span', {className: 'val'}, ...content));
  const rows = [slot(0, el('em', {textContent: '動作'}),
    head ? el('code', {textContent: head}) : el('span', {className: 'ghost', textContent: '未設定'}),
    el('span', {className: 'desc', textContent: about.split('\n')[0], title: about}))];   // 長い説明は 1 行目だけ (全文はツールチップ)
  params.forEach((type, i) => {
    const role = roles[i];
    const label = role ? el('em', {}, el('span', {}, icon(role[0]), role[1]), el('small', {textContent: PARAM_LABEL[type] || ''}))
      : el('em', {textContent: PARAM_LABEL[type] || `引数 ${i + 1}`});
    rows.push(slot(i + 1, label, slotValue(type, tokens[i + 1]?.text)));
  });
  // マクロなど中身のある動作は、実際に何が押されるかも出す
  const plain = roles.length && bindingList(defined?.props.bindings || '').every(part => !definedNode(part.slice(1)));
  if (defined && !plain && tokens.length > params.length)
    rows.push(el('div', {className: 'effect'}, el('em', {textContent: '押すと'}), viz(text)));
  app.edit.slots.replaceChildren(...rows);
}

// ---- キーの動作のコピーとペースト ----
export let clip = localStorage.getItem('clip') || '';   // コピーしたバインディング (ページを開き直しても残す)

export function copyKey() {
  clip = app.edit.input.value.trim().replace(/\s+/g, ' ');
  localStorage.setItem('clip', clip);
  navigator.clipboard?.writeText(clip).catch(() => {});
  app.edit.paste.disabled = !clip;
  app.edit.paste.title = pasteTitle();
  notice('コピーしました');
}

export const pasteTitle = () => clip ? `ペースト: ${clip}` : 'ペースト (まだ何もコピーしていません)';

export async function pasteKey() {
  if (!clip) return;
  const target = app.edit;
  acClose();
  const row = (label, binding) => el('div', {className: 'effect'}, el('em', {textContent: label}),
    el('div', {}, viz(binding), el('div', {className: 'meta', textContent: binding})));
  const yes = await confirmBox('このキーにペーストしますか？',
    el('div', {className: 'keys'}, baseCap(target.pos),
      el('span', {className: 'meta', textContent: `${state.layers[target.layer]} レイヤー · 位置 ${target.pos}`})),
    row('いまの動作', state.bindings[target.layer][target.pos]), row('ペースト後', clip));
  if (!yes || app.edit !== target) return target.input?.focus();
  app.edit.input.value = clip;
  app.edit.input.dispatchEvent(new Event('input', {bubbles: true}));
  acClose();
  markDirty();
  app.edit.slots.firstChild.focus();
  notice('ペーストしました。「保存」を押すと反映されます');
}

export function openKey(layer, pos) {
  app.edit = {type: 'key', layer, pos, version: app.version};
  startEditor(`キーを編集`);
  app.edit.input = el('input', {value: state.bindings[layer][pos], spellcheck: false, autocomplete: 'off'});
  complete(app.edit.input, (text, caret) => bindingContext(text, caret, {smart: true}));
  app.edit.paste = el('button', {type: 'button', className: 'icon', title: pasteTitle(), disabled: !clip, onclick: pasteKey}, icon('paste'));
  editor.querySelector('.tools').prepend(
    el('button', {type: 'button', className: 'icon', title: 'このキーの動作をコピー', onclick: copyKey}, icon('copy')), app.edit.paste);
  app.edit.slots = el('div', {className: 'slots'});
  app.edit.input.addEventListener('input', drawSlots);
  drawSlots();
  const set = binding => () => {
    app.edit.input.value = binding;
    app.edit.input.dispatchEvent(new Event('input', {bubbles: true}));
    acClose();
  };
  editor.append(
    el('div', {className: 'keys'}, baseCap(pos),
      el('span', {className: 'meta', textContent: `${state.layers[layer]} レイヤー · 位置 ${pos}`})),
    app.edit.slots,
    el('details', {className: 'acc', open: localStorage.getItem('raw') === 'open',
                   ontoggle: e => localStorage.setItem('raw', e.target.open ? 'open' : 'closed')},
      el('summary', {textContent: 'バインディングを文字で直接入力'}),
      el('div', {className: 'acc-body'}, app.edit.input,
        el('div', {className: 'hint', textContent: 'tab や vol のようにキー名を打つと候補が出ます。Enter で保存。'}))));
  // 元に戻す: まだ保存していない変更を捨てて、保存されている内容に戻す
  app.edit.revert = el('button', {textContent: '元に戻す', title: '保存していない変更を取り消す', disabled: true,
                              style: 'margin-left:auto', onclick: () => { set(state.bindings[layer][pos])(); app.edit.slots.firstChild.focus(); }});
  finishEditor(app.edit.revert);
  app.edit.slots.firstChild.focus();   // 入力欄ではなく「動作」の枠にフォーカスを置く
}
