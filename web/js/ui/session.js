// 画面全体で共有する、変わっていく値。

export const app = {
  version: null,       // 表示している内容の版 (保存のときにサーバーへ送る)
  boot: null,          // サーバーの起動 ID。変わったらサーバーが新しくなったので読み込み直す
  edit: null,          // 編集中の対象 (キー or ノード)
  activeLayer: 0,      // 表示しているレイヤー
  activeTab: 'combos', // 右パネルで開いている一覧
};
