// ---- 入力補完: 候補の絞り込み ----

let usage = new Map();   // このキーマップで使われている回数 (よく使うものを上に出す)
function countUsage() {
  usage = new Map();
  const nodes = Object.values(state.sections || {}).flat();
  const texts = [...(state.bindings || []).flat(), ...nodes.flatMap(node => node.props.map(prop => prop[1]))];
  for (const text of texts)
    for (const word of text.match(/&?[A-Za-z_]\w*\(?/g) || []) usage.set(word, (usage.get(word) || 0) + 1);
}

// 一致の強さ: 完全一致 > 前方一致 > 単語の頭 > 途中 > 飛び飛び (lsft → LSHFT)
function matchScore(query, text, loose) {
  text = text.toLowerCase();
  if (text === query) return 1000;
  if (text.startsWith(query)) return 800 - Math.min(99, text.length - query.length);
  const at = text.indexOf(query);
  if (at > 0) return (/[\W_]/.test(text[at - 1]) ? 600 : 400) - Math.min(99, at);
  if (!loose || query.length < 2 || text[0] !== query[0]) return 0;
  let found = 0, gaps = 0, last = -1;
  for (let i = 0; i < text.length && found < query.length; i++) {
    if (text[i] !== query[found]) continue;
    if (last >= 0) gaps += i - last - 1;
    last = i;
    found++;
  }
  return found === query.length ? 250 - Math.min(99, gaps * 5 + text.length) : 0;
}

// 候補を絞り込んで並べる。名前・別名・説明・入力される文字 (! など) のどれでも探せる
function rank(list, query, {prefix = '', boost = () => 0, weight = 1} = {}) {
  const q = query.toLowerCase();
  const used = name => usage.get(prefix + name) || 0;
  const out = [];
  list.forEach((row, order) => {
    const popular = row.names.reduce((a, b) => used(b) > used(a) ? b : a);
    let name = popular, score = q ? 0 : 1;
    if (q) {
      for (const candidate of row.names) {
        const s = matchScore(q, candidate.replace(/"/g, ''), true) + (candidate === popular ? 1 : 0);
        if (s > score && s > 1) { score = s; name = candidate; }
      }
      const other = Math.max(row.ch && row.ch.toLowerCase() === q ? 950 : 0, 0.6 * matchScore(q, row.desc || '', false));
      if (other > score) { score = other; name = popular; }
    }
    if (!score) return;
    const total = row.names.reduce((n, candidate) => n + used(candidate), 0);
    // 何も打っていないうちは一覧の順のまま、打ち始めたらよく使うものを少し上に出す
    out.push({row, name, order, score: (score + (q ? Math.min(total, 6) * 6 : 0) + boost(row)) * weight});
  });
  return out.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, 60);
}

// behavior の引数の種類。マクロや hold-tap は中身から割り出す
// (&lt_to_layer_0 → レイヤー, キーコード / &mkp_to0 → マウスボタン)
function paramsOf(name, depth = 0) {
  if (BEHAVIORS[name]) return BEHAVIORS[name][2];
  if (MACRO_CONTROLS[name]) return MACRO_CONTROLS[name][1];
  for (const section of ['macros', 'behaviors']) {
    const node = (state.sections?.[section] || []).find(n => n.label === name);
    if (!node) continue;
    const props = Object.fromEntries(node.props);
    const compatible = props.compatible || '';
    const types = Array(+(props['#binding-cells'] || '').replace(/\D/g, '') || 0).fill('any');
    const words = (props.bindings || '').match(/&\w+|[\w()]+/g) || [];
    if (depth > 4) return types;
    if (/hold-tap|sticky-key/.test(compatible)) {
      words.filter(w => w[0] === '&').slice(0, types.length).forEach((w, i) => {
        types[i] = paramsOf(w.slice(1), depth + 1)?.[0] || 'any';
      });
    } else if (compatible.includes('macro')) {
      const pending = [];   // [マクロの引数, 渡す先の引数]
      let current = null, arg = 0;
      for (const w of words) {
        const pass = w.match(/^&macro_param_(\d)to(\d)$/);
        if (pass) pending.push([pass[1] - 1, pass[2] - 1]);
        else if (w[0] !== '&') {
          const hit = w === 'MACRO_PLACEHOLDER' && current ? pending.findIndex(p => p[1] === arg) : -1;
          if (hit >= 0) {
            const [from] = pending.splice(hit, 1)[0];
            if (from < types.length) types[from] = paramsOf(current, depth + 1)?.[arg] || 'any';
          }
          arg++;
        } else if (!MACRO_CONTROLS[w.slice(1)]) { current = w.slice(1); arg = 0; }
      }
    }
    return types;
  }
  return null;   // 知らない behavior
}

function behaviorRows(macro) {
  const list = [];
  for (const section of ['behaviors', 'macros']) {
    for (const node of state.sections?.[section] || []) {
      if (!node.label) continue;
      const kind = (Object.fromEntries(node.props).compatible || '').replace(/"|zmk,(behavior-)?/g, '');
      list.push({names: [node.label], desc: node.note ? node.note.split('\n')[0] : `${kind || section} (このキーマップで定義)`, mark: '★'});
    }
  }
  for (const [name, [title, desc]] of Object.entries(BEHAVIORS)) list.push({names: [name], desc: `${title} · ${desc}`});
  if (macro) for (const [name, [desc]] of Object.entries(MACRO_CONTROLS)) list.push({names: [name], desc, mark: '⚙'});
  return list;
}

// 候補 1 行の見た目。レイヤーは名前で探せるが、入力されるのは番号
const shownAs = hit => {
  const name = hit.row.layer ? hit.row.names[0] : hit.name;
  return {label: name, insert: name, mark: hit.row.mark, desc: hit.row.desc,
          alias: hit.row.layer ? [] : hit.row.names.filter(n => n !== name).slice(0, 2)};
};

const layerRows = () => state.layers.map((name, i) => ({names: [String(i), name], desc: name, layer: true}));

function sigOf(name, params, index) {
  const title = BEHAVIORS[name]?.[0] || MACRO_CONTROLS[name]?.[0] || '';
  return {name: '&' + name, params: params.map(type => PARAM_LABEL[type] || type), index, title};
}

// バインディングの入力位置から、いま何を入力しようとしているかを割り出して候補を返す
//   multi: 複数のバインディングを並べられる / macro: マクロの中 / bare: 引数なしで behavior だけ並べる
//   smart: & なしでキー名を打ったら &kp 付きで提案する
function bindingContext(text, caret, {multi = false, macro = false, bare = false, smart = false} = {}) {
  const before = text.slice(0, caret);
  const start = before.search(/[^\s<>,]*$/);
  const end = caret + text.slice(caret).search(/\W|$/);
  const token = before.slice(start);
  const amp = start > 0 ? before.lastIndexOf('&', start - 1) : -1;
  const head = amp < 0 ? '' : before.slice(amp, start);
  const item = (hit, extra) => ({...shownAs(hit), from: start, to: end, score: hit.score, ...extra});

  const behaviors = query => {
    const hits = rank(behaviorRows(macro), query, {prefix: '&'}).map(hit => item(hit, {
      label: '&' + hit.name, insert: '&' + hit.name,
      space: !bare && (paramsOf(hit.name) || []).length > 0,
    }));
    if (smart && !bare && query && !token.startsWith('&')) {
      // キー名や説明だけ打った場合 (tab, vol, かな…) は &kp 付きで提案する
      const keys = KEY_ROWS.filter(row => row.group !== 'fn');
      hits.push(...rank(keys, query, {weight: 0.9}).map(hit => item(hit, {label: '&kp ' + hit.name, insert: '&kp ' + hit.name})));
      hits.sort((a, b) => b.score - a.score);
    }
    return {query, items: hits.slice(0, 60)};
  };

  if (token.startsWith('&')) return behaviors(token.slice(1));
  if (!head || bare || /[<>,]/.test(head)) return behaviors(token);

  const words = head.trim().split(/\s+/);
  const name = words[0].slice(1);
  let params = paramsOf(name);
  if (!params) return null;
  if (name === 'bt' && words[1] && !/^BT_(SEL|DISC)$/.test(words[1])) params = ['bt'];
  const index = words.length - 1;
  if (index >= params.length) return multi ? behaviors(token) : {query: token, items: [], sig: sigOf(name, params, -1)};

  const type = params[index];
  const more = index < params.length - 1;
  const sig = sigOf(name, params, index);
  let query = token, from = start, close = 0, list;
  if (type === 'keycode' || type === 'mod' || type === 'any') {
    // LC(LS(TAB)) のように修飾の中にいるときは、括弧の内側だけを補完する
    const paren = token.lastIndexOf('(');
    query = token.slice(paren + 1);
    from = start + paren + 1;
    close = paren < 0 ? 0 : token.split('(').length - token.split(')').length;
    if (query.includes(')')) return {query, items: [], sig};
    list = KEY_ROWS;
  } else if (type === 'layer') list = layerRows();
  else list = ENUMS[type] || [];
  if (macro) list = [{names: ['MACRO_PLACEHOLDER'], desc: 'マクロの引数がここに入る', mark: '⚙'}, ...list];

  const boost = row => type === 'mod' && row.group === 'mod' ? (query ? 40 : 300) : 0;
  const items = rank(list, query, {boost}).map(hit => {
    const fn = hit.name.endsWith('(');
    return item(hit, {from, close: fn ? 0 : close, keep: fn, space: !fn && more});
  });
  return {query, items, sig};
}

const compatibleNow = () => edit?.rows?.find(row => row.name.value.trim() === 'compatible')?.value.value || '';

// いま編集しているノードで使えるプロパティ (種類が分からなければ null)
function knownProps(section) {
  if (PROPS[section]) return PROPS[section];
  const compatible = compatibleNow();
  const kind = Object.keys(PROPS).find(key => compatible.includes('behavior-' + key));
  return kind ? PROPS[kind] : null;
}

function propNameContext(section, row, text) {
  const taken = edit.rows.filter(r => r !== row).map(r => r.name.value.trim());
  const list = (knownProps(section) || NODE_PROPS).filter(([name]) => !taken.includes(name))
    .map(([name, value, desc]) => ({names: [name], desc, value}));
  const items = rank(list, text.trim()).map(hit => ({
    label: hit.name, desc: hit.row.desc, alias: [], insert: hit.name, from: 0, to: text.length,
    then: () => {
      // 値が空なら既定値を入れて、すぐ書き換えられるよう中身を選択する
      if (row.value.value || !hit.row.value) return;
      row.value.value = hit.row.value;
      row.value.dispatchEvent(new Event('input', {bubbles: true}));
      row.value.focus();
      const wrapped = /^[<"][^]*[>"]$/.test(hit.row.value);
      row.value.setSelectionRange(wrapped ? 1 : 0, hit.row.value.length - (wrapped ? 1 : 0));
    },
  }));
  return {query: text.trim(), items};
}

function propValueContext(section, row, text, caret) {
  const name = row.name.value.trim();
  const compatible = compatibleNow();
  if (name === 'bindings' || name === 'sensor-bindings') {
    return bindingContext(text, caret, {
      multi: true, macro: section === 'macros', smart: section !== 'behaviors',
      bare: section === 'behaviors' && /hold-tap|sticky-key/.test(compatible),
    });
  }
  // 値全体を置き換えるもの
  const whole = {flavor: ENUMS.flavor, compatible: COMPATIBLES[section], '#binding-cells': ENUMS.cells,
                 '#sensor-binding-cells': ENUMS.cells}[name];
  // 空白区切りで並べるもの
  const words = {layers: layerRows, 'if-layers': layerRows, 'then-layer': layerRows, mods: () => ENUMS.mods,
                 'keep-mods': () => ENUMS.mods, 'continue-list': () => KEY_ROWS.filter(r => r.group !== 'fn')}[name];
  if (!whole && !words) return null;
  const before = text.slice(0, caret);
  const from = whole ? 0 : before.search(/[^\s<>,()|]*$/);
  const to = whole ? text.length : caret + text.slice(caret).search(/\W|$/);
  const query = (whole ? text : before.slice(from)).replace(/[<>"]/g, '').trim();
  const items = rank(whole || words(), query).map(hit => ({...shownAs(hit), from, to}));
  return {query, items};
}

// ---- 入力補完: 候補の表示と操作 ----

const ac = {box: el('div', {id: 'ac', hidden: true}), head: el('div', {className: 'ac-head'}),
            body: el('div', {className: 'ac-body'}), input: null, items: [], index: -1, quiet: false, pick: null};
ac.box.append(ac.head, ac.body);
const providers = new WeakMap();
document.body.append(ac.box);
ac.box.onmousedown = e => {
  if (e.target === ac.pick?.search) return;   // 検索欄はそのままクリックできるようにする
  e.preventDefault();   // 入力欄のフォーカスを保つ
  const row = e.target.closest('[data-i]');
  if (row) (ac.pick ? pickAccept : acAccept)(ac.items[+row.dataset.i]);
};
editor.addEventListener('scroll', () => acClose());
addEventListener('resize', () => acClose());

function complete(input, provider, {onFocus = false} = {}) {
  providers.set(input, provider);
  const update = () => acUpdate(input);
  input.addEventListener('input', update);
  input.addEventListener('click', update);
  if (onFocus) input.addEventListener('focus', update);
  input.addEventListener('blur', () => { if (!ac.pick) acClose(); });   // 枠から開いた一覧は検索欄が持つ
  input.addEventListener('keydown', acKey);
}

function acClose() {
  ac.box.hidden = true;
  ac.input = null;
  ac.pick = null;
  ac.head.replaceChildren();
}

// 入力欄に打っているときの候補
function acUpdate(input) {
  if (ac.quiet) { ac.quiet = false; return acClose(); }
  const context = providers.get(input)(input.value, input.selectionEnd);
  if (!context || !(context.items.length || context.sig)) return acClose();
  for (const item of context.items)
    item.exact = input.value.slice(item.from, item.to) === item.insert && !item.space && !item.keep;
  ac.head.replaceChildren();
  Object.assign(ac, {input, pick: null, items: context.items, index: context.query && context.items.length ? 0 : -1});
  acRender(context, input);
}

function acRender(context, anchor) {
  const parts = [];
  if (context.sig) {
    const {name, params, index, title} = context.sig;
    parts.push(el('div', {className: 'ac-sig'}, el('b', {textContent: name}),
      ...params.map((label, i) => el('span', {className: i === index ? 'on' : '', textContent: label})),
      el('em', {textContent: params.length ? title : `${title} (引数なし)`})));
  }
  if (ac.items.length) {
    parts.push(el('div', {className: 'ac-list'}, ...ac.items.map((item, i) => {
      const row = el('div', {className: 'ac-row'},
        el('span', {className: 'mark', textContent: item.mark || ''}),
        el('code', {textContent: item.label}, ...(item.alias?.length ? [el('small', {textContent: item.alias.join(' ')})] : [])),
        el('i', {textContent: item.desc || '', title: item.desc || ''}));
      row.dataset.i = i;
      return row;
    })), el('div', {className: 'ac-foot', textContent: '↑↓ 選択 · Enter / Tab 確定 · Esc 閉じる'}));
  } else if (ac.pick) {
    parts.push(el('div', {className: 'ac-foot', textContent: '当てはまる候補がありません'}));
  }
  ac.body.replaceChildren(...parts);
  ac.box.hidden = false;

  // パネルの幅いっぱいに、基準の部品のすぐ下 (入らなければ上) へ出す
  const field = anchor.getBoundingClientRect(), host = editor.getBoundingClientRect();
  const below = innerHeight - field.bottom - 12, above = field.top - 12;
  const under = below >= 220 || below >= above;
  Object.assign(ac.box.style, {
    left: host.left + 10 + 'px', width: host.width - 20 + 'px', maxHeight: Math.min(380, under ? below : above) + 'px',
    top: under ? field.bottom + 4 + 'px' : 'auto', bottom: under ? 'auto' : innerHeight - field.top + 4 + 'px',
  });
  acMark();   // 大きさが決まってから、選択中の行までスクロールする
}

// ---- 枠や部品をクリックして選ぶ ----
// バインディングの n 番目 (0 = 動作、1 以降 = 引数) を選び直す。入力欄には触れず、
// 一覧の中の検索欄で絞り込んで、選んだらその部分だけを置き換える。
//   anchorOf(n): n 番目を表す部品 (一覧を出す位置と、選んだあとのフォーカス先)
function pickToken(n, input = edit.input, anchorOf = () => input) {
  const token = tokensOf(input.value)[n];
  const end = input.value.trimEnd().length;
  const search = el('input', {className: 'ac-search', placeholder: '名前や説明で絞り込む (例: tab、vol、かな)',
                              spellcheck: false, autocomplete: 'off'});
  ac.head.replaceChildren(search);
  Object.assign(ac, {input, pick: {
    n, search, anchorOf, span: token || {from: end, to: input.value.length},
    lead: token || !end ? '' : ' ',   // 引数を足すときは空白で区切る
  }});
  search.oninput = pickRefresh;
  search.onkeydown = pickKey;
  search.onblur = () => { if (ac.pick?.search === search) acClose(); };
  pickRefresh();
  search.focus();
}

function pickRefresh() {
  const {input, pick} = ac;
  const {span, lead, search} = pick;
  const query = search.value;
  const base = span.from + lead.length;
  const virtual = input.value.slice(0, span.from) + lead + query + input.value.slice(span.to);
  const context = providers.get(input)(virtual, base + query.length) || {query, items: []};
  // LC( のように括弧の中を選んでいるときは、外側 (LC() を残して中だけ差し替える
  for (const item of context.items) item.prefix = query.slice(0, Math.max(0, item.from - base));
  const now = input.value.slice(span.from, span.to);
  const current = query ? -1 : context.items.findIndex(item => item.insert === now);
  ac.items = context.items;
  ac.index = current >= 0 ? current : query && context.items.length ? 0 : -1;
  acRender(context, pick.anchorOf(pick.n) || input);
}

function pickAccept(item) {
  const {input, pick} = ac;
  const {span, lead, n, anchorOf} = pick;
  if (item.keep) {   // LC( などは、続けて中のキーを選ぶ
    pick.search.value = item.prefix + item.insert;
    return pickRefresh();
  }
  const text = input.value;
  // 動作ごと入れ替える候補 (&kp TAB など) は、後ろの引数も含めて置き換える
  const whole = n === 0 && item.insert.includes(' ');
  input.value = text.slice(0, span.from) + lead + item.prefix + item.insert + ')'.repeat(item.close || 0)
    + (whole ? '' : text.slice(span.to));
  if (n === 0 && !whole) {   // 動作を変えたら、引数の数を新しい動作に合わせる
    const tokens = tokensOf(input.value);
    const params = paramsOf(tokens[0].text.slice(1));
    if (params && tokens.length - 1 > params.length) input.value = input.value.slice(0, tokens[params.length].to);
  }
  acClose();
  ac.quiet = true;
  input.dispatchEvent(new Event('input', {bubbles: true}));
  ac.quiet = false;
  // まだ決まっていない引数があれば、続けて選ぶ
  if (item.space) {
    const tokens = tokensOf(input.value);
    const count = (paramsOf(tokens[0].text.slice(1)) || []).length;
    for (let i = 1; i <= count; i++) if (!tokens[i]) return pickToken(i, input, anchorOf);
  }
  anchorOf(n)?.focus?.();
}

function pickKey(e) {
  const item = ac.items[ac.index];
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && ac.items.length) {
    const step = e.key === 'ArrowDown' ? 1 : -1;
    ac.index = (Math.max(ac.index, step > 0 ? -1 : 0) + step + ac.items.length) % ac.items.length;
    acMark();
  } else if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
    if (item) pickAccept(item);
  } else if (e.key === 'Escape') {
    const {n, anchorOf} = ac.pick;
    acClose();
    anchorOf(n)?.focus?.();
  } else return;
  e.preventDefault();
  e.stopPropagation();
}

function acMark() {
  ac.box.querySelectorAll('.ac-row').forEach((row, i) => {
    row.classList.toggle('on', i === ac.index);
    if (i === ac.index) row.scrollIntoView({block: 'nearest'});
  });
}

function acAccept(item) {
  const input = ac.input, text = input.value;
  let insert = item.insert, to = item.to;
  if (item.close) {   // 開いたままの括弧を閉じる
    const have = text.slice(to).match(/^\)*/)[0].length;
    to += have;
    insert += ')'.repeat(Math.max(item.close, have));
  }
  if (item.space) {   // 続けて次の引数を入力できるようにする
    if (/^[ \t]/.test(text.slice(to))) to++;
    insert += ' ';
  }
  input.value = text.slice(0, item.from) + insert + text.slice(to);
  input.setSelectionRange(item.from + insert.length, item.from + insert.length);
  ac.quiet = !(item.space || item.keep);
  input.dispatchEvent(new Event('input', {bubbles: true}));
  ac.quiet = false;
  item.then?.();
}

function acKey(e) {
  const open = !ac.box.hidden && ac.input === e.target;
  if (!open) {
    if (e.key === 'ArrowDown' && e.target.tagName === 'INPUT') { e.preventDefault(); acUpdate(e.target); }
    return;
  }
  const item = ac.items[ac.index];
  if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && ac.items.length) {
    const step = e.key === 'ArrowDown' ? 1 : -1;
    ac.index = (Math.max(ac.index, step > 0 ? -1 : 0) + step + ac.items.length) % ac.items.length;
    acMark();
  } else if ((e.key === 'Enter' || e.key === 'Tab') && item && !item.exact && !e.isComposing) {
    acAccept(item);
  } else if (e.key === 'Escape') {
    acClose();
  } else {
    if (e.key === 'Enter' || e.key === 'Tab') acClose();   // そのまま保存・移動させる
    return;
  }
  e.preventDefault();
  e.stopPropagation();
}
