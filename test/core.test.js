// 画面側のロジック (web/js/core) のテスト。DOM を使わないので Node だけで動く。
//   node --test test/*.test.js
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {act, kindOf, layerIndex, layerLabel, legendOf, paramsOf, bindingList, tokensOf} from '../web/js/core/binding.js';
import {bindingContext, rank} from '../web/js/core/complete.js';
import {countUsage, setState} from '../web/js/core/store.js';
import {KEY_ROWS} from '../web/js/core/zmk.js';

const node = (label, props, note = '') => ({label, name: label, note, props: Object.entries(props)});
setState({
  layers: ['default', 'FUNCTION', 'NUM', 'ARROW', 'MOUSE'],
  bindings: [['&kp Q', '&lt_to_layer_0 4 P', '&mt_bspc LEFT_GUI ESCAPE'], [], [], [], []],
  combos: [],
  defines: {NAV: 3, FN: 1},
  sections: {
    keymap: [], combos: [], conditional_layers: [],
    macros: [
      node('to_layer_0', {compatible: '"zmk,behavior-macro-one-param"', '#binding-cells': '<1>',
        bindings: '<&to 0 &macro_param_1to1 &kp MACRO_PLACEHOLDER>'}),
      node('mkp_to0', {compatible: '"zmk,behavior-macro-one-param"', '#binding-cells': '<1>',
        bindings: '<&macro_param_1to1>,\n<&macro_press>,\n<&mkp MACRO_PLACEHOLDER>,\n<&macro_pause_for_release>,\n' +
          '<&macro_param_1to1>,\n<&macro_release>,\n<&mkp MACRO_PLACEHOLDER>,\n<&macro_tap>,\n<&to 0>'}),
      node('pair', {compatible: '"zmk,behavior-macro-two-param"', '#binding-cells': '<2>',
        bindings: '<&macro_param_1to1>,\n<&macro_tap>,\n<&kp MACRO_PLACEHOLDER &macro_param_2to1>,\n<&macro_tap>,\n' +
          '<&kp MACRO_PLACEHOLDER>,\n<&macro_tap>,\n<&kp LEFT>'}),
    ],
    behaviors: [
      node('lt_to_layer_0', {compatible: '"zmk,behavior-hold-tap"', bindings: '<&mo>, <&to_layer_0>', '#binding-cells': '<2>'}),
      node('mt_bspc', {compatible: '"zmk,behavior-hold-tap"', bindings: '<&kp>, <&kp>', '#binding-cells': '<2>'}),
    ],
  },
});
countUsage();

const texts = tree => tree.steps.filter(step => step.t === 'step').map(step => [step.mode, step.node.text ?? step.node.t]);

test('修飾つきのキーは同時押しになる', () => {
  const tree = act('&kp LC(LS(TAB))');
  assert.equal(tree.t, 'chord');
  assert.deepEqual(tree.items.map(item => item.text), ['⌃', '⇧', '⇥']);
});

test('mt / lt は長押しとタップに分かれる', () => {
  const mt = act('&mt LSHFT A');
  assert.deepEqual([mt.t, mt.hold.text, mt.tap.text], ['ht', '⇧', 'A']);
  const lt = act('&lt 2 SPACE');
  assert.deepEqual([lt.hold.t, lt.hold.layer, lt.tap.text], ['layer', '2', '␣']);
});

test('自作のマクロは引数を当てはめて展開する', () => {
  assert.deepEqual(texts(act('&pair LPAR RPAR')), [['tap', '('], ['tap', ')'], ['tap', '←']]);
});

test('押す → 離すまで待つ → 離す のマクロ', () => {
  const tree = act('&mkp_to0 MB1');
  assert.deepEqual(tree.steps.map(step => step.t === 'step' ? step.mode : step.t), ['press', 'pause', 'release', 'tap']);
  assert.equal(tree.steps[0].node.text, '左クリック');
});

test('自作の hold-tap は中のマクロまでたどる', () => {
  const tree = act('&lt_to_layer_0 4 P');
  assert.deepEqual([tree.t, tree.hold.layer, tree.tap.t], ['ht', '4', 'macro']);
  assert.deepEqual(texts(tree.tap), [['tap', 'layer'], ['tap', 'P']]);
});

test('引数が足りないときは穴として残す / 知らない動作はそのまま', () => {
  assert.equal(act('&kp').ph, true);
  assert.deepEqual(act('&nope X'), {t: 'ghost', text: '&nope X'});
});

test('キーに書く文字', () => {
  assert.deepEqual(legendOf('&lt_to_layer_0 4 P'), {tap: 'P', hold: 'MOUSE', holdLayer: '4'});
  assert.equal(legendOf('&pair LPAR RPAR').tap, '()');   // 最後にカーソルを戻す ← は書かない
  assert.equal(legendOf('&trans').tap, '▽');
  assert.equal(legendOf('&mo 3').tap, 'ARROW');
});

test('レイヤーは番号でも #define した名前でも指定できる', () => {
  assert.deepEqual([layerIndex('3'), layerIndex('NAV'), layerIndex('FN')], [3, 3, 1]);
  assert.ok(Number.isNaN(layerIndex('UNKNOWN')));
  assert.deepEqual([layerLabel('NAV'), layerLabel('4'), layerLabel('UNKNOWN')], ['ARROW', 'MOUSE', 'UNKNOWN']);
  assert.deepEqual(legendOf('&lt NAV SPACE'), {tap: '␣', hold: 'ARROW', holdLayer: 'NAV'});
});

test('色分けの種類', () => {
  const kinds = ['&kp A', '&kp LSHFT', '&mo 1', '&mkp_to0 MB1', '&pair LPAR RPAR', '&bt BT_CLR', '&trans', '&lt_to_layer_0 4 P', '&mt_bspc LCTRL Z'];
  assert.deepEqual(kinds.map(kindOf), ['key', 'mod', 'layer', 'mouse', 'macro', 'system', 'trans', 'layer', 'mod']);
});

test('引数の種類を定義から割り出す', () => {
  assert.deepEqual(paramsOf('lt_to_layer_0'), ['layer', 'keycode']);
  assert.deepEqual(paramsOf('mkp_to0'), ['mkp']);
  assert.deepEqual(paramsOf('pair'), ['keycode', 'keycode']);
  assert.equal(paramsOf('nope'), null);
});

test('バインディングの切り分け', () => {
  assert.deepEqual(bindingList('<&macro_tap>, <&kp A &kp B>'), ['&macro_tap', '&kp A', '&kp B']);
  assert.deepEqual(tokensOf('&mt  LSHFT A').map(token => token.text), ['&mt', 'LSHFT', 'A']);
});

test('候補: キーコードを前方一致で', () => {
  const context = bindingContext('&kp ta', 6);
  assert.equal(context.items[0].insert, 'TAB');
  assert.deepEqual([context.items[0].from, context.items[0].to], [4, 6]);
  assert.equal(context.sig.name, '&kp');
});

test('候補: キー名だけ打ったら &kp 付きで提案する', () => {
  const context = bindingContext('vol', 3, {smart: true});
  assert.equal(context.items[0].insert, '&kp C_VOL_UP');
});

test('候補: レイヤーの引数はレイヤーの一覧', () => {
  const context = bindingContext('&mo ', 4);
  assert.deepEqual(context.items.map(item => item.insert), ['0', '1', '2', '3', '4']);
  assert.equal(context.items[4].desc, 'MOUSE');
});

test('候補: 修飾の括弧の中では、閉じ括弧を補う', () => {
  const context = bindingContext('&kp LC(ta', 9);
  assert.deepEqual([context.items[0].insert, context.items[0].close, context.items[0].from], ['TAB', 1, 7]);
});

test('候補: 飛び飛びの入力でも見つける', () => {
  assert.equal(rank(KEY_ROWS, 'lsft')[0].row.names[0], 'LSHFT');
  assert.equal(rank(KEY_ROWS, 'バックスペース').length, 0);
  assert.equal(rank(KEY_ROWS, 'backspace')[0].row.names[0], 'BSPC');
});
