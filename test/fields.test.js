// 編集フォームの決まりごと (web/js/core/fields.js) のテスト。保存時にファイルへ書く内容を決める部分。
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {bindingRulesFor, cellsProp, fieldInfoFor, formatValue, joinBindings, knownPropsFor} from '../web/js/core/fields.js';

const HOLD_TAP = '"zmk,behavior-hold-tap"', MACRO1 = '"zmk,behavior-macro-one-param"';
const names = props => props.map(([name]) => name);

test('使える設定はノードの種類で変わる', () => {
  assert.ok(names(knownPropsFor('combos', '')).includes('timeout-ms'));
  assert.ok(names(knownPropsFor('behaviors', HOLD_TAP)).includes('flavor'));
  assert.ok(!names(knownPropsFor('behaviors', '"zmk,behavior-tap-dance"')).includes('flavor'));
  assert.ok(names(knownPropsFor('macros', MACRO1)).includes('wait-ms'));
  assert.equal(knownPropsFor('behaviors', '"zmk,behavior-unknown"'), null);
});

test('入力欄の種類', () => {
  const type = (section, compatible, name, value) => fieldInfoFor(section, compatible, name, value).type;
  assert.equal(type('combos', '', 'timeout-ms', '<50>'), 'number');
  assert.equal(type('combos', '', 'timeout-ms', ''), 'number');          // 未設定でも既定値の形から決まる
  assert.equal(type('combos', '', 'slow-release', ''), 'flag');
  assert.equal(type('combos', '', 'layers', '<0 1>'), 'layers');
  assert.equal(type('combos', '', 'key-positions', '<1 2>'), 'positions');
  assert.equal(type('behaviors', HOLD_TAP, 'hold-trigger-key-positions', '<1 2>'), 'numbers');
  assert.equal(type('behaviors', HOLD_TAP, 'flavor', '"balanced"'), 'enum');
  assert.equal(type('behaviors', HOLD_TAP, 'bindings', '<&kp>, <&kp>'), 'bindings');
  assert.equal(type('behaviors', '"zmk,behavior-mod-morph"', 'mods', '<(MOD_LSFT|MOD_RSFT)>'), 'mods');
  assert.equal(type('keymap', '', 'display-name', '"Nav"'), 'string');
  assert.equal(type('macros', MACRO1, 'my-custom', '<3>'), 'number');     // 知らない名前でも数値なら数値欄
});

test('引数の数は種類から決まるので入力欄を出さない', () => {
  assert.equal(fieldInfoFor('behaviors', HOLD_TAP, '#binding-cells', '<2>').type, 'hidden');
  assert.equal(fieldInfoFor('behaviors', '"zmk,behavior-unknown"', '#binding-cells', '<2>').type, 'enum');
  assert.deepEqual(cellsProp(HOLD_TAP), ['#binding-cells', '<2>']);
  assert.deepEqual(cellsProp(MACRO1), ['#binding-cells', '<1>']);
  assert.deepEqual(cellsProp('"zmk,behavior-sensor-rotate"'), ['#sensor-binding-cells', '<0>']);
  assert.equal(cellsProp('"zmk,behavior-unknown"'), null);
});

test('入力欄で扱えない書き方は、生の文字列のまま編集する', () => {
  assert.equal(fieldInfoFor('combos', '', 'timeout-ms', '<(40 + 10)>').type, 'raw');
  assert.equal(fieldInfoFor('combos', '', 'layers', '<DEFAULT NAV>').type, 'raw');
  assert.equal(fieldInfoFor('keymap', '', 'display-name', 'NAME_MACRO').type, 'raw');
});

test('bindings の並べ方の決まり', () => {
  assert.deepEqual(bindingRulesFor('combos', '', 'bindings').fixed, ['押すと']);
  assert.deepEqual(bindingRulesFor('behaviors', HOLD_TAP, 'bindings'), {fixed: ['長押し', 'タップ'], bare: true});
  assert.equal(bindingRulesFor('macros', MACRO1, 'bindings').macro, true);
  assert.equal(bindingRulesFor('behaviors', '"zmk,behavior-tap-dance"', 'bindings').label(1), '2 回');
  assert.equal(bindingRulesFor('keymap', '', 'sensor-bindings').join, 'cell');
});

test('バインディングの並びを値に書き戻す', () => {
  assert.equal(joinBindings({join: 'cell'}, ['&kp  TAB']), '<&kp TAB>');
  assert.equal(joinBindings({fixed: ['長押し', 'タップ'], bare: true}, ['&kp', '&kp']), '<&kp>, <&kp>');
  assert.equal(joinBindings({join: 'macro'}, ['&macro_tap', '&kp A', '&kp B']), '<&macro_tap &kp A &kp B>');
  const long = ['&macro_param_1to1', '&macro_press', '&mkp MACRO_PLACEHOLDER', '&macro_pause_for_release'];
  assert.equal(joinBindings({join: 'macro'}, long), long.map(item => `<${item}>`).join(',\n'));
  assert.equal(joinBindings({}, ['', '  ']), '');                         // 空なら書かない
  assert.equal(joinBindings({}, ['&kp A', '', '&kp B']), '<&kp A>, <&kp B>');
});

test('入力欄の中身を値にする (空なら書かない)', () => {
  assert.equal(formatValue.number('40'), '<40>');
  assert.equal(formatValue.number(''), '');
  assert.equal(formatValue.numbers(' 0 1 2 '), '<0 1 2>');
  assert.equal(formatValue.string('My "Layer"'), '"My Layer"');
  assert.equal(formatValue.layers(['0', '3']), '<0 3>');
  assert.equal(formatValue.layers([]), '');
  assert.equal(formatValue.mods(['MOD_LSFT', 'MOD_RSFT']), '<(MOD_LSFT|MOD_RSFT)>');
});

test('並び順に意味があるバインディングは、途中の空欄を詰めない', () => {
  const holdTap = {fixed: ['長押し', 'タップ'], bare: true};
  assert.equal(joinBindings(holdTap, ['', '&kp']), '<&kp>, <&kp>');
  assert.equal(joinBindings(holdTap, [' ', '&to_layer_0']), '<&kp>, <&to_layer_0>');
  assert.equal(joinBindings({fixed: ['そのまま', '修飾と一緒']}, ['', '&kp B']), '<&none>, <&kp B>');
  assert.equal(joinBindings({fixed: ['時計回り', '反時計回り']}, ['', '&kp DOWN']), '<&none>, <&kp DOWN>');
  assert.equal(joinBindings(holdTap, ['&mo', '']), '<&mo>');             // 後ろの空欄は今までどおり書かない
  assert.equal(joinBindings(holdTap, ['', '']), '');
  assert.equal(joinBindings({fixed: ['押すと'], join: 'cell'}, ['']), '');
});

test('入力欄の中身は devicetree として正しい形にそろえる', () => {
  assert.deepEqual(['1.5', '1e3', '-1', '007', ' ', 'abc'].map(formatValue.number), ['<1>', '<1000>', '<0>', '<7>', '', '']);
  assert.equal(formatValue.number('1e30'), '<4294967295>');
  assert.equal(formatValue.numbers('1, 2'), '<1 2>');
  assert.equal(formatValue.numbers('1,2;3'), '<1 2 3>');
  assert.equal(formatValue.numbers(' , '), '');
  assert.equal(formatValue.string('Na\\'), '"Na"');
  assert.equal(formatValue.string('Na\\\\'), '"Na\\\\"');                   // \\ は 1 文字の \ なのでそのまま
  assert.equal(formatValue.string('a\\"'), '"a"');
  assert.equal(formatValue.string('"'), '');
  for (const text of ['1.5', '-1']) assert.match(formatValue.number(text), /^<\s*\d+\s*>$/);
});
