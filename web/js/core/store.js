// いま表示しているキーマップの内容 (サーバーの /state の結果) と、そこから数えた使用回数。

export let state = {combos: [], layers: [], base: []};

// ---- 入力補完: 候補の絞り込み ----

export let usage = new Map();   // このキーマップで使われている回数 (よく使うものを上に出す)

export function countUsage() {
  usage = new Map();
  const nodes = Object.values(state.sections || {}).flat();
  const texts = [...(state.bindings || []).flat(), ...nodes.flatMap(node => node.props.map(prop => prop[1]))];
  for (const text of texts)
    for (const word of text.match(/&?[A-Za-z_]\w*\(?/g) || []) usage.set(word, (usage.get(word) || 0) + 1);
}

// 新しい内容に入れ替える (ほかのモジュールからは代入できないので、ここを通す)
export function setState(next) {
  state = next;
}
