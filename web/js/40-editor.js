// ---- 未保存の変更 ----
function snapshot() {
  if (edit.type === 'key') return edit.input.value.trim().replace(/\s+/g, ' ');
  const fresh = edit.section === 'combos' && edit.index < 0;   // 作りかけのコンボは、キーを選んだだけなら黙って閉じてよい
  return JSON.stringify([edit.name.value, edit.label.value,
    edit.rows.filter(row => row.name.value.trim() && !row.skip && !(fresh && row.name.value.trim() === 'key-positions'))
      .map(row => [row.name.value.trim(), row.value.value.trim()])]);
}
const isDirty = () => !!edit && edit.clean !== undefined && snapshot() !== edit.clean;
function markDirty() {
  edit?.saveButton?.classList.toggle('dirty', isDirty());
  if (edit?.revert) edit.revert.disabled = !isDirty();   // 変更があるときだけ押せる
}

// 編集画面を閉じたり入れ替えたりする前に呼ぶ。続けてよければ true
async function leave() {
  if (!isDirty()) return true;
  acClose();
  const target = edit;
  const answer = await choiceBox('変更を保存しますか？',
    [el('div', {className: 'hint', textContent: 'まだ保存していない変更があります。'})],
    [['保存する', 'save', 'primary'], ['保存しない', 'discard'], ['キャンセル', null]]);
  if (answer === 'discard') return true;
  if (answer !== 'save' || edit !== target) return false;
  return save();   // 保存に失敗したら (書式エラーなど) 画面に残る
}
const go = async action => { if (await leave()) action(); };

// 選択肢つきのポップアップ。押したボタンの値を返す (Esc / 外側をクリック → null)
function choiceBox(title, content, buttons) {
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
const confirmBox = (title, ...content) => choiceBox(title, content, [['OK', true, 'primary'], ['キャンセル', false]]);

// 引数 1 つ分の絵 (種類に合わせて描き分ける)
function slotValue(type, value) {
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

// 引数がタップ / 長押しのどちらに当たるか
function slotRoles(name) {
  const holdTap = name === 'mt' || name === 'lt' || (definedNode(name)?.props.compatible || '').includes('hold-tap');
  if (holdTap) return [['hold', '長押し'], ['tap', 'タップ']];
  return name === 'inc_dec_kp' ? [['cw', '時計回り'], ['ccw', '反時計回り']] : [];
}

const tokensOf = text => [...text.matchAll(/\S+/g)].map(m => ({text: m[0], from: m.index, to: m.index + m[0].length}));

// キーの動作を、クリックして変えられる枠として描く
function drawSlots() {
  const text = edit.input.value;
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
    onclick: () => pickToken(n, edit.input, i => edit.slots.children[i])},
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
  edit.slots.replaceChildren(...rows);
}

// ---- キーの動作のコピーとペースト ----
let clip = localStorage.getItem('clip') || '';   // コピーしたバインディング (ページを開き直しても残す)

function copyKey() {
  clip = edit.input.value.trim().replace(/\s+/g, ' ');
  localStorage.setItem('clip', clip);
  navigator.clipboard?.writeText(clip).catch(() => {});
  edit.paste.disabled = !clip;
  edit.paste.title = pasteTitle();
  notice('コピーしました');
}
const pasteTitle = () => clip ? `ペースト: ${clip}` : 'ペースト (まだ何もコピーしていません)';

async function pasteKey() {
  if (!clip) return;
  const target = edit;
  acClose();
  const row = (label, binding) => el('div', {className: 'effect'}, el('em', {textContent: label}),
    el('div', {}, viz(binding), el('div', {className: 'meta', textContent: binding})));
  const yes = await confirmBox('このキーにペーストしますか？',
    el('div', {className: 'keys'}, baseCap(target.pos),
      el('span', {className: 'meta', textContent: `${state.layers[target.layer]} レイヤー · 位置 ${target.pos}`})),
    row('いまの動作', state.bindings[target.layer][target.pos]), row('ペースト後', clip));
  if (!yes || edit !== target) return target.input?.focus();
  edit.input.value = clip;
  edit.input.dispatchEvent(new Event('input', {bubbles: true}));
  acClose();
  markDirty();
  edit.slots.firstChild.focus();
  notice('ペーストしました。「保存」を押すと反映されます');
}

function openKey(layer, pos) {
  edit = {type: 'key', layer, pos, version};
  startEditor(`キーを編集`);
  edit.input = el('input', {value: state.bindings[layer][pos], spellcheck: false, autocomplete: 'off'});
  complete(edit.input, (text, caret) => bindingContext(text, caret, {smart: true}));
  edit.paste = el('button', {type: 'button', className: 'icon', title: pasteTitle(), disabled: !clip, onclick: pasteKey}, icon('paste'));
  editor.querySelector('.tools').prepend(
    el('button', {type: 'button', className: 'icon', title: 'このキーの動作をコピー', onclick: copyKey}, icon('copy')), edit.paste);
  edit.slots = el('div', {className: 'slots'});
  edit.input.addEventListener('input', drawSlots);
  drawSlots();
  const set = binding => () => {
    edit.input.value = binding;
    edit.input.dispatchEvent(new Event('input', {bubbles: true}));
    acClose();
  };
  editor.append(
    el('div', {className: 'keys'}, baseCap(pos),
      el('span', {className: 'meta', textContent: `${state.layers[layer]} レイヤー · 位置 ${pos}`})),
    edit.slots,
    el('details', {className: 'acc', open: localStorage.getItem('raw') === 'open',
                   ontoggle: e => localStorage.setItem('raw', e.target.open ? 'open' : 'closed')},
      el('summary', {textContent: 'バインディングを文字で直接入力'}),
      el('div', {className: 'acc-body'}, edit.input,
        el('div', {className: 'hint', textContent: 'tab や vol のようにキー名を打つと候補が出ます。Enter で保存。'}))));
  // 元に戻す: まだ保存していない変更を捨てて、保存されている内容に戻す
  edit.revert = el('button', {textContent: '元に戻す', title: '保存していない変更を取り消す', disabled: true,
                              style: 'margin-left:auto', onclick: () => { set(state.bindings[layer][pos])(); edit.slots.firstChild.focus(); }});
  finishEditor(edit.revert);
  edit.slots.firstChild.focus();   // 入力欄ではなく「動作」の枠にフォーカスを置く
}
