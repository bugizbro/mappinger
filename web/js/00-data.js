const TITLES = {keymap: 'レイヤー', combos: 'コンボ', macros: 'マクロ', behaviors: 'Behavior',
                conditional_layers: '条件付きレイヤー'};
const KINDS = {key: '文字・記号', mod: '修飾キー', layer: 'レイヤー切替', mouse: 'マウス',
               macro: 'マクロ・特殊', system: 'システム', trans: '透過 (下のレイヤーのキー)', none: '無効'};
// 「追加」で最初に入れておく内容: [種類の表示名, ラベルを付けるか, プロパティ]
const TEMPLATES = {
  keymap: [['レイヤー', false, []]],
  combos: [['コンボ', false, [['bindings', '<&kp A>'], ['key-positions', '<>'], ['layers', '<0>'],
                              ['require-prior-idle-ms', '<150>']]]],
  conditional_layers: [['条件付きレイヤー', false, [['if-layers', '<1 2>'], ['then-layer', '<3>']]]],
  macros: [
    ['マクロ (引数なし)', true, [['compatible', '"zmk,behavior-macro"'], ['#binding-cells', '<0>'],
      ['bindings', '<&macro_tap &kp A &kp B>']]],
    ['マクロ (引数 1 つ)', true, [['compatible', '"zmk,behavior-macro-one-param"'], ['#binding-cells', '<1>'],
      ['bindings', '<&macro_param_1to1 &kp MACRO_PLACEHOLDER>']]],
    ['マクロ (引数 2 つ)', true, [['compatible', '"zmk,behavior-macro-two-param"'], ['#binding-cells', '<2>'],
      ['bindings', '<&macro_param_1to1 &kp MACRO_PLACEHOLDER>,\n<&macro_param_2to1 &kp MACRO_PLACEHOLDER>']]],
  ],
  behaviors: [
    ['Hold-Tap', true, [['compatible', '"zmk,behavior-hold-tap"'], ['#binding-cells', '<2>'],
      ['flavor', '"balanced"'], ['tapping-term-ms', '<200>'], ['quick-tap-ms', '<0>'],
      ['bindings', '<&kp>, <&kp>']]],
    ['Tap-Dance', true, [['compatible', '"zmk,behavior-tap-dance"'], ['#binding-cells', '<0>'],
      ['tapping-term-ms', '<200>'], ['bindings', '<&kp A>, <&kp B>']]],
    ['Mod-Morph', true, [['compatible', '"zmk,behavior-mod-morph"'], ['#binding-cells', '<0>'],
      ['bindings', '<&kp A>, <&kp B>'], ['mods', '<(MOD_LSFT|MOD_RSFT)>']]],
    ['Sticky Key', true, [['compatible', '"zmk,behavior-sticky-key"'], ['#binding-cells', '<1>'],
      ['bindings', '<&kp>'], ['release-after-ms', '<1000>'], ['quick-release', '']]],
    ['Sensor Rotate (エンコーダー)', true, [['compatible', '"zmk,behavior-sensor-rotate"'],
      ['#sensor-binding-cells', '<0>'], ['bindings', '<&kp UP>, <&kp DOWN>']]],
  ],
};

const $ = id => document.getElementById(id);
const map = $('map'), editor = $('editor'), browser = $('browser'), list = $('list');
const statusEl = $('status'), errorEl = $('error'), info = $('info');
let version = null;
let boot = null;           // サーバーの起動 ID。変わったらツールが更新されたので読み込み直す
let state = {combos: [], layers: [], base: []};
let edit = null;           // 編集中の対象 (キー or ノード)
let activeLayer = 0;
let activeTab = 'combos';

const el = (tag, props = {}, ...kids) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
};
const layerGroups = () => [...map.querySelectorAll('g[class^="layer-"]')];
const layerOf = node => node.closest('g[class^="layer-"]');
const numberIn = (node, prefix) => +node.getAttribute('class').match(new RegExp(prefix + '-(\\d+)'))[1];
const fit = area => { area.rows = Math.min(12, area.value.split('\n').length); };
const comboRows = () => activeTab === 'combos' ? list.children : [];

function keyChips(positions, output) {
  const box = el('span', {className: 'keys'});
  const caps = positions.map(baseCap);
  box.append(caps.length > 1
    ? el('span', {className: 'chord', title: '同時に押す'}, ...joinWith(caps, () => el('span', {className: 'plus', textContent: '+'})))
    : caps[0] || '');
  if (output !== undefined) box.append(el('span', {className: 'arrow'}, icon('gives', 'を同時に押すと')), output);
  return box;
}

// バインディングの種類 (色分け用)
function kindOf(binding) {
  const [head, ...args] = binding.split(' ');
  const name = head.slice(1);
  if (name === 'trans' || name === 'none') return name;
  for (const section of ['macros', 'behaviors']) {
    const node = state.sections[section].find(n => n.label === name);
    if (!node) continue;
    const props = Object.fromEntries(node.props);
    const inner = props.bindings || '';
    if (/&(mkp|mmv|msc)\b/.test(inner)) return 'mouse';
    if (section === 'macros') return 'macro';
    if (/&(mo|lt|to|tog|sl)\b/.test(inner.split(',')[0])) return 'layer';
    return (props.compatible || '').includes('hold-tap') ? 'mod' : 'macro';
  }
  if (['mo', 'lt', 'to', 'tog', 'sl'].includes(name)) return 'layer';
  if (['mt', 'sk'].includes(name)) return 'mod';
  if (['mkp', 'mmv', 'msc'].includes(name)) return 'mouse';
  if (['bt', 'out', 'bootloader', 'sys_reset', 'soft_off', 'studio_unlock', 'ext_power'].includes(name)) return 'system';
  if (name !== 'kp') return 'macro';
  const modifier = /^[LR](SHIFT|SHFT|CTRL|ALT|GUI|WIN|CMD|META)$|^(LEFT|RIGHT)_(SHIFT|CONTROL|ALT|GUI|WIN|COMMAND|META)$/;
  return modifier.test(args[0]) ? 'mod' : 'key';
}

// ---- 入力補完: 候補の一覧 ----

// 記号だけで表示されるキー (図で大きく見せる)
const SYMBOLS = /^[⇧⌃⌥⌘⌫⌦⏎␣⇥⎋⇪←→↑↓↖↘⇞⇟⏮⏭⏯🔇🔊🔉🔆🔅]+$/u;

// キーコード: [名前 (別名を空白区切り), 記号, 説明]。先頭の名前が既定で入力される
const KEY_GROUPS = {
  mod: [
    ['LSHFT LEFT_SHIFT LSHIFT', '⇧', '左 Shift'],
    ['LCTRL LEFT_CONTROL', '⌃', '左 Control'],
    ['LALT LEFT_ALT', '⌥', '左 Alt / Option'],
    ['LGUI LEFT_GUI LCMD LEFT_COMMAND LWIN LEFT_WIN LMETA LEFT_META', '⌘', '左 GUI (Command / Windows)'],
    ['RSHFT RIGHT_SHIFT RSHIFT', '⇧', '右 Shift'],
    ['RCTRL RIGHT_CONTROL', '⌃', '右 Control'],
    ['RALT RIGHT_ALT', '⌥', '右 Alt / Option (AltGr)'],
    ['RGUI RIGHT_GUI RCMD RIGHT_COMMAND RWIN RIGHT_WIN RMETA RIGHT_META', '⌘', '右 GUI (Command / Windows)'],
  ],
  fn: [
    ['LS(', '⇧', 'Shift を押しながら… 例: LS(TAB)'],
    ['LC(', '⌃', 'Control を押しながら… 例: LC(A)'],
    ['LA(', '⌥', 'Alt / Option を押しながら…'],
    ['LG(', '⌘', 'GUI (Command) を押しながら… 例: LG(V)'],
    ['RS(', '⇧', '右 Shift を押しながら…'],
    ['RC(', '⌃', '右 Control を押しながら…'],
    ['RA(', '⌥', '右 Alt (AltGr) を押しながら…'],
    ['RG(', '⌘', '右 GUI を押しながら…'],
  ],
  edit: [
    ['BSPC BACKSPACE', '⌫', 'Backspace 後退 (前の文字を消す)'],
    ['DEL DELETE', '⌦', 'Delete 削除 (後ろの文字を消す)'],
    ['RET ENTER RETURN', '⏎', 'Enter / Return 改行'],
    ['SPACE', '␣', 'Space 空白 スペース'],
    ['TAB', '⇥', 'Tab タブ'],
    ['ESC ESCAPE', '⎋', 'Escape エスケープ'],
    ['CAPS CAPSLOCK CLCK', '⇪', 'Caps Lock'],
    ['INS INSERT', '', 'Insert 挿入'],
  ],
  nav: [
    ['LEFT LEFT_ARROW', '←', '左矢印 カーソル左'],
    ['DOWN DOWN_ARROW', '↓', '下矢印 カーソル下'],
    ['UP UP_ARROW', '↑', '上矢印 カーソル上'],
    ['RIGHT RIGHT_ARROW', '→', '右矢印 カーソル右'],
    ['HOME', '↖', 'Home 行頭'],
    ['END', '↘', 'End 行末'],
    ['PG_UP PAGE_UP', '⇞', 'Page Up 前のページ'],
    ['PG_DN PAGE_DOWN', '⇟', 'Page Down 次のページ'],
  ],
  jp: [
    ['LANG1 LANGUAGE_1 LANG_HANGEUL', 'かな', 'かな (macOS の日本語入力オン)'],
    ['LANG2 LANGUAGE_2 LANG_HANJA', '英数', '英数 (macOS の日本語入力オフ)'],
    ['LANG5 LANGUAGE_5 LANG_ZENKAKUHANKAKU', '', '全角/半角'],
    ['LANG3 LANGUAGE_3 LANG_KATAKANA', '', 'カタカナ'],
    ['LANG4 LANGUAGE_4 LANG_HIRAGANA', '', 'ひらがな'],
    ['INT_HENKAN INT4 INTERNATIONAL_4', '', '変換 (JIS)'],
    ['INT_MUHENKAN INT5 INTERNATIONAL_5', '', '無変換 (JIS)'],
    ['INT_KANA INT2 INT_KATAKANAHIRAGANA INTERNATIONAL_2', '', 'カタカナ ひらがな (JIS)'],
    ['INT_YEN INT3 INTERNATIONAL_3', '¥', '円記号 ¥ と | (JIS)'],
    ['INT_RO INT1 INTERNATIONAL_1', '', 'ろ \\ と _ (JIS)'],
    ['GLOBE C_AC_NEXT_KEYBOARD_LAYOUT_SELECT', '🌐', '地球儀キー (fn) 入力ソース切替'],
  ],
  symbol: [
    ['MINUS', '-', 'マイナス ハイフン'], ['UNDER UNDERSCORE', '_', 'アンダースコア 下線'],
    ['EQUAL', '=', 'イコール 等号'], ['PLUS', '+', 'プラス'],
    ['SEMI SEMICOLON', ';', 'セミコロン'], ['COLON', ':', 'コロン'],
    ['SQT SINGLE_QUOTE APOS APOSTROPHE', "'", 'シングルクォート アポストロフィ'],
    ['DQT DOUBLE_QUOTES', '"', 'ダブルクォート 二重引用符'],
    ['COMMA', ',', 'カンマ'], ['DOT PERIOD', '.', 'ピリオド ドット'],
    ['FSLH SLASH', '/', 'スラッシュ'], ['QMARK QUESTION', '?', 'クエスチョン 疑問符'],
    ['BSLH BACKSLASH', '\\', 'バックスラッシュ'], ['PIPE', '|', 'パイプ 縦線'],
    ['GRAVE', '`', 'バッククォート グレイヴ'], ['TILDE', '~', 'チルダ'],
    ['EXCL EXCLAMATION', '!', 'エクスクラメーション 感嘆符'], ['AT AT_SIGN', '@', 'アットマーク'],
    ['HASH POUND', '#', 'ハッシュ シャープ'], ['DLLR DOLLAR', '$', 'ドル'],
    ['PRCNT PERCENT', '%', 'パーセント'], ['CARET', '^', 'キャレット ハット'],
    ['AMPS AMPERSAND', '&', 'アンパサンド アンド'], ['STAR ASTERISK ASTRK', '*', 'アスタリスク 星'],
    ['LPAR LEFT_PARENTHESIS', '(', '左丸括弧 かっこ'], ['RPAR RIGHT_PARENTHESIS', ')', '右丸括弧 かっこ'],
    ['LBKT LEFT_BRACKET', '[', '左角括弧 ブラケット'], ['RBKT RIGHT_BRACKET', ']', '右角括弧 ブラケット'],
    ['LBRC LEFT_BRACE', '{', '左波括弧 ブレース'], ['RBRC RIGHT_BRACE', '}', '右波括弧 ブレース'],
    ['LT LESS_THAN', '<', '小なり 山括弧'], ['GT GREATER_THAN', '>', '大なり 山括弧'],
    ['NUHS NON_US_HASH', '', '# と ~ (ISO 配列)'], ['NUBS NON_US_BACKSLASH NON_US_BSLH', '', '\\ と | (ISO 配列)'],
  ],
  media: [
    ['C_VOL_UP C_VOLUME_UP', '🔊', '音量を上げる volume'],
    ['C_VOL_DN C_VOLUME_DOWN', '🔉', '音量を下げる volume'],
    ['C_MUTE', '🔇', 'ミュート 消音'],
    ['C_PP C_PLAY_PAUSE', '⏯', '再生 / 一時停止 play'],
    ['C_NEXT', '⏭', '次の曲'], ['C_PREV C_PREVIOUS', '⏮', '前の曲'],
    ['C_STOP', '⏹', '停止'], ['C_FF C_FAST_FORWARD', '⏩', '早送り'], ['C_RW C_REWIND', '⏪', '巻き戻し'],
    ['C_EJECT', '⏏', '取り出し'],
    ['C_BRI_UP C_BRIGHTNESS_INC C_BRI_INC', '🔆', '画面を明るく brightness'],
    ['C_BRI_DN C_BRIGHTNESS_DEC C_BRI_DEC', '🔅', '画面を暗く brightness'],
    ['C_AL_LOCK C_AL_SCREENSAVER C_AL_COFFEE', '🔒', '画面ロック lock'],
    ['C_SLEEP', '', 'スリープ sleep'], ['C_PWR C_POWER', '', '電源 power'],
    ['C_AC_DESKTOP_SHOW_ALL_WINDOWS', '', 'すべてのウィンドウを表示 (Mission Control)'],
    ['C_AC_DESKTOP_SHOW_ALL_APPLICATIONS', '', 'すべてのアプリを表示 (Launchpad)'],
    ['C_VOICE_COMMAND', '', '音声コマンド (Siri / 音声入力)'],
    ['C_AC_SEARCH', '', '検索 (Spotlight)'], ['C_AC_HOME', '', 'ホーム'],
    ['C_AC_BACK', '', '戻る (ブラウザ)'], ['C_AC_FORWARD', '', '進む (ブラウザ)'], ['C_AC_REFRESH', '', '再読み込み'],
    ['C_AC_COPY', '', 'コピー'], ['C_AC_CUT', '', '切り取り'], ['C_AC_PASTE', '', '貼り付け ペースト'],
    ['C_AC_UNDO', '', '元に戻す'], ['C_AC_REDO', '', 'やり直す'],
    ['C_AC_ZOOM_IN', '', '拡大'], ['C_AC_ZOOM_OUT', '', '縮小'],
    ['C_AL_CALC C_AL_CALCULATOR', '', '電卓'],
  ],
  system: [
    ['PSCRN PRINTSCREEN', '', 'Print Screen 画面キャプチャ'], ['SLCK SCROLLLOCK', '', 'Scroll Lock'],
    ['PAUSE_BREAK', '', 'Pause / Break'],
    ['K_APP K_APPLICATION K_CMENU K_CONTEXT_MENU', '', 'アプリケーションキー (右クリックメニュー)'],
    ['K_PWR K_POWER', '', '電源'], ['K_SLEEP', '', 'スリープ'], ['K_LOCK K_SCREENSAVER K_COFFEE', '', '画面ロック'],
    ['K_CUT', '', '切り取り'], ['K_COPY', '', 'コピー'], ['K_PASTE', '', '貼り付け'],
    ['K_UNDO', '', '元に戻す'], ['K_REDO K_AGAIN', '', 'やり直す'], ['K_FIND', '', '検索'], ['K_HELP', '', 'ヘルプ'],
    ['K_MUTE', '', 'ミュート (キーボードページ)'], ['K_VOL_UP K_VOLUME_UP', '', '音量を上げる (キーボードページ)'],
    ['K_VOL_DN K_VOLUME_DOWN', '', '音量を下げる (キーボードページ)'],
  ],
  keypad: [
    ['KP_PLUS', '+', 'テンキー +'], ['KP_MINUS KP_SUBTRACT', '-', 'テンキー -'],
    ['KP_MULTIPLY KP_ASTERISK', '*', 'テンキー *'], ['KP_DIVIDE KP_SLASH', '/', 'テンキー /'],
    ['KP_ENTER', '⏎', 'テンキー Enter'], ['KP_DOT', '.', 'テンキー .'], ['KP_EQUAL', '=', 'テンキー ='],
    ['KP_COMMA', ',', 'テンキー ,'], ['KP_NUM KP_NUMLOCK KP_NLCK', '', 'Num Lock'],
    ['KP_LPAR KP_LEFT_PARENTHESIS', '(', 'テンキー ('], ['KP_RPAR KP_RIGHT_PARENTHESIS', ')', 'テンキー )'],
  ],
};
const KEY_ROWS = [];
(() => {
  const add = (group, names, mark, desc, ch) =>
    KEY_ROWS.push({group, names: names.split(' '), mark, desc, ch: ch ?? (group === 'symbol' ? mark : '')});
  for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') add('letter', c, '', `${c.toLowerCase()} と ${c}`);
  [...')!@#$%^&*('].forEach((shifted, n) => add('number', `N${n} NUMBER_${n}`, '', `${n} と ${shifted} (数字キー)`, String(n)));
  for (const group of ['mod', 'edit', 'nav', 'jp', 'symbol', 'fn']) for (const row of KEY_GROUPS[group]) add(group, ...row);
  for (let n = 1; n <= 24; n++) add('function', `F${n}`, '', `ファンクションキー F${n}`);
  for (const group of ['media', 'system', 'keypad']) for (const row of KEY_GROUPS[group]) add(group, ...row);
  for (let n = 0; n <= 9; n++) add('keypad', `KP_N${n} KP_NUMBER_${n}`, '', `テンキー ${n}`);
})();

// 標準の behavior: [名前, 説明, 引数の種類]
const BEHAVIORS = {
  kp: ['Key Press', 'キーを押す', ['keycode']],
  mt: ['Mod-Tap', '長押しで修飾キー / 単押しでキー', ['mod', 'keycode']],
  lt: ['Layer-Tap', '長押しでレイヤー / 単押しでキー', ['layer', 'keycode']],
  mo: ['Momentary Layer', '押している間だけレイヤーを有効に', ['layer']],
  to: ['To Layer', 'レイヤーへ切り替える', ['layer']],
  tog: ['Toggle Layer', 'レイヤーのオン / オフを切り替える', ['layer']],
  sl: ['Sticky Layer', '次の 1 キーだけレイヤーを有効に', ['layer']],
  sk: ['Sticky Key', '次の 1 キーだけ修飾キーを効かせる', ['mod']],
  kt: ['Key Toggle', 'キーを押しっぱなし / 離すを切り替える', ['keycode']],
  trans: ['Transparent', '透過 (下のレイヤーのキーを使う)', []],
  none: ['None', '何もしない', []],
  caps_word: ['Caps Word', '次の単語だけ大文字で入力', []],
  key_repeat: ['Key Repeat', '直前のキーをもう一度', []],
  gresc: ['Grave Escape', 'Esc。Shift / GUI と一緒なら `', []],
  mkp: ['Mouse Button', 'マウスボタンを押す', ['mkp']],
  mmv: ['Mouse Move', 'カーソルを動かす', ['mmv']],
  msc: ['Mouse Scroll', 'スクロールする', ['msc']],
  bt: ['Bluetooth', 'Bluetooth の接続先を操作する', ['bt', 'profile']],
  out: ['Output Selection', '出力先 (USB / Bluetooth) を切り替える', ['out']],
  bootloader: ['Bootloader', 'ファームウェア書き込みモードに入る', []],
  sys_reset: ['Reset', 'キーボードを再起動する', []],
  soft_off: ['Soft Off', '電源を切る (ソフトオフ)', []],
  studio_unlock: ['Studio Unlock', 'ZMK Studio のロックを解除する', []],
  ext_power: ['External Power', '外部電源 (LED など) を切り替える', ['ep']],
  rgb_ug: ['RGB Underglow', 'RGB ライトを操作する', ['rgb']],
  bl: ['Backlight', 'バックライトを操作する', ['bl']],
  inc_dec_kp: ['Sensor Rotate Key Press', 'エンコーダー: 時計回り / 反時計回りのキー', ['keycode', 'keycode']],
};
const MACRO_CONTROLS = {
  macro_tap: ['これ以降のバインディングをタップする (押して離す)', []],
  macro_press: ['これ以降のバインディングを押したままにする', []],
  macro_release: ['これ以降のバインディングを離す', []],
  macro_pause_for_release: ['マクロのキーを離すまでここで待つ', []],
  macro_wait_time: ['バインディング間の待ち時間を変える', ['ms']],
  macro_tap_time: ['タップで押している時間を変える', ['ms']],
  macro_param_1to1: ['マクロの第 1 引数を、次のバインディングの第 1 引数に渡す', []],
  macro_param_1to2: ['マクロの第 1 引数を、次のバインディングの第 2 引数に渡す', []],
  macro_param_2to1: ['マクロの第 2 引数を、次のバインディングの第 1 引数に渡す', []],
  macro_param_2to2: ['マクロの第 2 引数を、次のバインディングの第 2 引数に渡す', []],
};
// マクロの制御用バインディングの、ひとことでの意味
const MACRO_SHORT = {
  macro_tap: 'ここからタップ (押して離す)', macro_press: 'ここから押したままにする', macro_release: 'ここから離す',
  macro_pause_for_release: 'キーを離すまで待つ', macro_wait_time: '次までの間隔 (ms)', macro_tap_time: '押している長さ (ms)',
  macro_param_1to1: '引数1 → 次の動作の第1引数', macro_param_1to2: '引数1 → 次の動作の第2引数',
  macro_param_2to1: '引数2 → 次の動作の第1引数', macro_param_2to2: '引数2 → 次の動作の第2引数',
};
const PARAM_LABEL = {keycode: 'キーコード', mod: '修飾キー', layer: 'レイヤー', mkp: 'マウスボタン', mmv: '移動方向',
  msc: 'スクロール方向', bt: 'BT コマンド', profile: 'プロファイル番号', out: '出力先', ep: '電源コマンド',
  rgb: 'RGB コマンド', bl: 'バックライトコマンド', ms: 'ミリ秒', any: '引数'};
const enumRows = list => list.map(([names, desc, mark = '']) => ({names: names.split(' '), desc, mark}));
const ENUMS = {
  mkp: enumRows([['MB1 LCLK', '左クリック'], ['MB2 RCLK', '右クリック'], ['MB3 MCLK', '中クリック (ホイール)'],
             ['MB4', '戻るボタン'], ['MB5', '進むボタン']]),
  mmv: enumRows([['MOVE_UP', '上へ', '↑'], ['MOVE_DOWN', '下へ', '↓'], ['MOVE_LEFT', '左へ', '←'], ['MOVE_RIGHT', '右へ', '→']]),
  msc: enumRows([['SCRL_UP', '上スクロール', '↑'], ['SCRL_DOWN', '下スクロール', '↓'],
             ['SCRL_LEFT', '左スクロール', '←'], ['SCRL_RIGHT', '右スクロール', '→']]),
  bt: enumRows([['BT_SEL', 'プロファイルを選ぶ (続けて番号 0-4)'], ['BT_CLR', '今のプロファイルのペアリングを消す'],
            ['BT_CLR_ALL', '全プロファイルのペアリングを消す'], ['BT_NXT', '次のプロファイルへ'],
            ['BT_PRV', '前のプロファイルへ'], ['BT_DISC', 'プロファイルを切断する (続けて番号 0-4)']]),
  profile: enumRows([0, 1, 2, 3, 4].map(n => [String(n), `プロファイル ${n}`])),
  out: enumRows([['OUT_TOG', 'USB と Bluetooth を切り替える'], ['OUT_USB', 'USB に出力'], ['OUT_BLE', 'Bluetooth に出力']]),
  ep: enumRows([['EP_TOG', '外部電源を切り替える'], ['EP_ON', '外部電源オン'], ['EP_OFF', '外部電源オフ']]),
  rgb: enumRows([['RGB_TOG', 'オン / オフ'], ['RGB_ON', 'オン'], ['RGB_OFF', 'オフ'], ['RGB_HUI', '色相 +'], ['RGB_HUD', '色相 -'],
             ['RGB_SAI', '彩度 +'], ['RGB_SAD', '彩度 -'], ['RGB_BRI', '明るさ +'], ['RGB_BRD', '明るさ -'],
             ['RGB_SPI', '速さ +'], ['RGB_SPD', '速さ -'], ['RGB_EFF', '次のエフェクト'], ['RGB_EFR', '前のエフェクト']]),
  bl: enumRows([['BL_TOG', 'オン / オフ'], ['BL_ON', 'オン'], ['BL_OFF', 'オフ'], ['BL_INC', '明るく'], ['BL_DEC', '暗く'],
            ['BL_CYCLE', '明るさを順に切り替える']]),
  mods: enumRows([['MOD_LSFT', '左 Shift', '⇧'], ['MOD_RSFT', '右 Shift', '⇧'], ['MOD_LCTL', '左 Control', '⌃'],
              ['MOD_RCTL', '右 Control', '⌃'], ['MOD_LALT', '左 Alt', '⌥'], ['MOD_RALT', '右 Alt', '⌥'],
              ['MOD_LGUI', '左 GUI', '⌘'], ['MOD_RGUI', '右 GUI', '⌘']]),
  flavor: enumRows([['"balanced"', '他のキーを押して離したら長押し扱い (おすすめ)'],
                ['"hold-preferred"', '他のキーを押した時点で長押し扱い'],
                ['"tap-preferred"', '時間が過ぎるまでは単押し扱い'],
                ['"tap-unless-interrupted"', '時間内に他のキーを押したときだけ長押し扱い']]),
  cells: enumRows([['<0>', '引数なし (&name)'], ['<1>', '引数 1 つ (&name A)'], ['<2>', '引数 2 つ (&name A B)']]),
};
const COMPATIBLES = {
  macros: enumRows([['"zmk,behavior-macro"', 'マクロ (引数なし)'], ['"zmk,behavior-macro-one-param"', 'マクロ (引数 1 つ)'],
                ['"zmk,behavior-macro-two-param"', 'マクロ (引数 2 つ)']]),
  behaviors: enumRows([['"zmk,behavior-hold-tap"', 'Hold-Tap: 長押しと単押しで別の動作'],
                   ['"zmk,behavior-tap-dance"', 'Tap-Dance: 連打の回数で別の動作'],
                   ['"zmk,behavior-mod-morph"', 'Mod-Morph: 修飾キーを押しているとき別の動作'],
                   ['"zmk,behavior-sticky-key"', 'Sticky Key: 次の 1 キーだけ効く'],
                   ['"zmk,behavior-sensor-rotate"', 'Sensor Rotate: エンコーダーの回転'],
                   ['"zmk,behavior-sensor-rotate-var"', 'Sensor Rotate (引数でキーを指定)'],
                   ['"zmk,behavior-caps-word"', 'Caps Word の設定違い'],
                   ['"zmk,behavior-key-repeat"', 'Key Repeat の設定違い']]),
};

// プロパティ: [名前, 選んだときに入れる値, 説明]
const NODE_PROPS = [
  ['compatible', '', '種類'], ['#binding-cells', '<0>', '呼び出すときの引数の数'],
  ['bindings', '<&kp A>', '実行する動作'], ['display-name', '"Name"', 'ZMK Studio に出す名前'],
];
const PROPS = {
  combos: [
    ['bindings', '<&kp A>', '同時押ししたときの動作'],
    ['key-positions', '<>', '同時押しするキーの位置 (「キーを選ぶ」で図から選べます)'],
    ['layers', '<0>', '有効にするレイヤー (無ければ全レイヤー)'],
    ['timeout-ms', '<50>', '同時押しとみなす時間 (既定 50ms)'],
    ['require-prior-idle-ms', '<150>', '直前の打鍵からこの時間内は発動しない (誤爆防止)'],
    ['slow-release', '', '全部のキーを離すまで押したままにする (フラグ)'],
  ],
  keymap: [
    ['display-name', '"Name"', 'ZMK Studio や画面に出すレイヤー名'],
    ['sensor-bindings', '<&inc_dec_kp C_VOL_UP C_VOL_DN>', 'エンコーダーを回したときの動作'],
  ],
  conditional_layers: [
    ['if-layers', '<1 2>', 'これらのレイヤーが全部有効なとき'],
    ['then-layer', '<3>', 'このレイヤーも有効にする'],
  ],
  macro: [
    ...NODE_PROPS,
    ['wait-ms', '<15>', 'バインディング間の待ち時間 (既定 15ms)'],
    ['tap-ms', '<30>', 'タップで押している時間 (既定 30ms)'],
  ],
  'hold-tap': [
    ...NODE_PROPS,
    ['flavor', '"balanced"', '長押し / 単押しの判定方法'],
    ['tapping-term-ms', '<200>', 'これ以上押し続けると長押し'],
    ['quick-tap-ms', '<175>', '単押し直後の再押しは長押しにしない (連打用)'],
    ['require-prior-idle-ms', '<150>', '直前の打鍵からこの時間内は必ず単押し (誤爆防止)'],
    ['hold-trigger-key-positions', '<>', 'ここに挙げた位置のキーを押したときだけ長押しにする'],
    ['hold-trigger-on-release', '', 'hold-trigger の判定をキーを離した時点にする (フラグ)'],
    ['hold-while-undecided', '', '判定が決まる前から長押し側を押しておく (フラグ)'],
    ['hold-while-undecided-linger', '', '単押しに決まっても長押し側をすぐ離さない (フラグ)'],
    ['retro-tap', '', '長押ししたまま何も押さずに離したら単押しを送る (フラグ)'],
  ],
  'tap-dance': [...NODE_PROPS, ['tapping-term-ms', '<200>', '次のタップを待つ時間 (既定 200ms)']],
  'mod-morph': [
    ...NODE_PROPS,
    ['mods', '<(MOD_LSFT|MOD_RSFT)>', 'この修飾キーを押していると 2 つ目の動作になる'],
    ['keep-mods', '<(MOD_LSFT)>', '2 つ目の動作に渡したままにする修飾キー'],
  ],
  'sticky-key': [
    ...NODE_PROPS,
    ['release-after-ms', '<1000>', '何も押さなければ解除するまでの時間'],
    ['quick-release', '', '次のキーを押した時点で解除する (フラグ)'],
    ['lazy', '', '次のキーを押す直前まで修飾キーを送らない (フラグ)'],
    ['ignore-modifiers', '', '修飾キーを押しても解除しない (フラグ)'],
  ],
  'sensor-rotate': [
    ['compatible', '', '種類'], ['#sensor-binding-cells', '<0>', '呼び出すときの引数の数'],
    ['bindings', '<&kp UP>, <&kp DOWN>', '時計回り, 反時計回りの動作'],
    ['tap-ms', '<20>', '1 ノッチごとに押している時間'],
  ],
  'caps-word': [
    ...NODE_PROPS,
    ['continue-list', '<UNDERSCORE BACKSPACE DELETE>', 'これらのキーでは Caps Word を解除しない'],
    ['mods', '<(MOD_LSFT)>', '文字に付ける修飾キー'],
  ],
  'key-repeat': [...NODE_PROPS, ['usage-pages', '<HID_USAGE_KEY>', '繰り返す対象の HID usage page']],
};
