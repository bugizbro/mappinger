// 入力補完の候補: 入力位置から何を入力しようとしているかを割り出し、候補を並べる。
// 画面 (DOM) には触らない。

import {BEHAVIORS, ENUMS, KEY_ROWS, MACRO_CONTROLS, PARAM_LABEL} from './zmk.js';
import {state, usage} from './store.js';
import {paramsOf} from './binding.js';

// 一致の強さ: 完全一致 > 前方一致 > 単語の頭 > 途中 > 飛び飛び (lsft → LSHFT)
export function matchScore(query, text, loose) {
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
export function rank(list, query, {prefix = '', boost = () => 0, weight = 1} = {}) {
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

export function behaviorRows(macro) {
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
export const shownAs = hit => {
  const name = hit.row.layer ? hit.row.names[0] : hit.name;
  return {label: name, insert: name, mark: hit.row.mark, desc: hit.row.desc,
          alias: hit.row.layer ? [] : hit.row.names.filter(n => n !== name).slice(0, 2)};
};

export const layerRows = () => state.layers.map((name, i) => ({names: [String(i), name], desc: name, layer: true}));

const KEY_TYPES = ['keycode', 'mod', 'any'];   // キーコードを書く引数

export function sigOf(name, params, index) {
  const title = BEHAVIORS[name]?.[0] || MACRO_CONTROLS[name]?.[0] || '';
  return {name: '&' + name, params: params.map(type => PARAM_LABEL[type] || type), index, title};
}

// バインディングの入力位置から、いま何を入力しようとしているかを割り出して候補を返す
//   multi: 複数のバインディングを並べられる / macro: マクロの中 / bare: 引数なしで behavior だけ並べる
//   smart: & なしでキー名を打ったら &kp 付きで提案する
export function bindingContext(text, caret, {multi = false, macro = false, bare = false, smart = false} = {}) {
  const before = text.slice(0, caret);
  // その位置より前の、同じバインディングの部分 (&mt LSHFT など)
  const headAt = at => { const amp = at > 0 ? before.lastIndexOf('&', at - 1) : -1; return amp < 0 ? '' : before.slice(amp, at); };
  let start = before.search(/[^\s<>,]*$/);
  if (start === caret && !bare && /\s[<>,]$/.test(before)) {
    // キーコードの引数の位置に , < > を 1 文字だけ打ったときは、区切りではなく「その文字を入力するキー」を探す
    const lead = headAt(caret - 1), words = lead.trim().split(/\s+/);
    const type = /[<>,]/.test(lead) ? null : paramsOf(words[0].slice(1))?.[words.length - 1];
    if (KEY_TYPES.includes(type)) start = caret - 1;
  }
  const end = caret + text.slice(caret).search(/\W|$/);
  const token = before.slice(start);
  const head = headAt(start);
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
  let toFn = end, toKey = end;   // 置き換える範囲の終わり (LC( などの候補 / ふつうのキーの候補)
  if (KEY_TYPES.includes(type)) {
    // LC(LS(TAB)) のように修飾の中にいるときは、括弧の内側だけを補完する
    let paren = token.lastIndexOf('(');
    // 「(」だけ、「LS((」のように修飾の名前が前に無い括弧は、( を入力するキーを探している
    if (paren === token.length - 1 && !/\w/.test(token[paren - 1] || '')) paren = paren ? token.lastIndexOf('(', paren - 1) : -1;
    query = token.slice(paren + 1);
    from = start + paren + 1;
    close = paren < 0 ? 0 : token.slice(0, paren + 1).split('(').length - token.slice(0, paren + 1).split(')').length;
    if (query.includes(')') && !(token === ')')) return {query, items: [], sig};   // 「)」だけなら ) を入力するキー
    if (text[end] === '(') {
      // すでに括弧が付いている修飾の名前 (LC(A) の LC) を直しているとき:
      // LC( などの候補は今ある ( まで、ふつうのキーの候補は対応する ) までを置き換える
      toFn = end + 1;
      toKey = end + text.slice(end).search(/[\s<>,]|$/);
      for (let i = end, depth = 0; i < toKey; i++) {
        if (text[i] === '(') depth++;
        else if (text[i] === ')' && --depth === 0) { toKey = i + 1; break; }
      }
    }
    list = KEY_ROWS;
  } else if (type === 'layer') list = layerRows();
  else list = ENUMS[type] || [];
  if (macro) list = [{names: ['MACRO_PLACEHOLDER'], desc: 'マクロの引数がここに入る', mark: '⚙'}, ...list];

  const boost = row => type === 'mod' && row.group === 'mod' ? (query ? 40 : 300) : 0;
  const items = rank(list, query, {boost}).map(hit => {
    const fn = hit.name.endsWith('(');
    return item(hit, {from, to: fn ? toFn : toKey, close: fn ? 0 : close, keep: fn, space: !fn && more});
  });
  return {query, items, sig};
}
