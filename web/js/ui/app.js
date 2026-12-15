// 入口: サーバーから内容を受け取って表示し、変更の知らせを待つ。

import {setState} from '../core/store.js';
import {errorEl, statusEl} from './dom.js';
import {app} from './session.js';
import {render} from './view.js';
import './layout.js';
import './popup.js';

let watching = '';   // つながっているときのステータスの文言 (切れたあと、つなぎ直したら戻す)

export async function refresh() {
  try {
    const next = await (await fetch('/state')).json();
    if (statusEl.classList.contains('down') && watching) statusEl.textContent = watching;
    statusEl.classList.remove('down');
    if (app.boot && next.boot !== app.boot) return location.reload();   // サーバーが新しくなった
    app.boot = next.boot;
    if (next.version !== app.version) {
      app.version = next.version;
      if (next.layers?.length) { setState(next); render(); }
      const problem = next.error ? '読み取りエラー (直前の内容を表示中): ' + next.error : next.note;
      errorEl.style.display = problem ? 'block' : 'none';
      errorEl.textContent = problem || '';
      statusEl.textContent = watching = 'ファイルを監視中 · 更新 ' + new Date().toLocaleTimeString();
      statusEl.classList.add('flash');
      setTimeout(() => statusEl.classList.remove('flash'), 900);
    }
  } catch {
    statusEl.classList.add('down');
    statusEl.textContent = 'サーバーに接続できません';
  }
}

// サーバーからの知らせ (キーマップが変わった / 画面のファイルが変わった) を受けて更新する
export function listen() {
  const source = new EventSource('/events');
  source.onmessage = e => {
    const data = JSON.parse(e.data);
    if (data.reload) location.reload();
    else if (data.boot !== app.boot || data.version !== app.version) refresh();
  };
  // つなぎ直したら、内容が変わっていなくてもステータスを戻す (切れている間の変更もここで拾う)
  source.onopen = () => { if (statusEl.classList.contains('down')) refresh(); };
  source.onerror = () => {   // 切れても EventSource が自動でつなぎ直す
    statusEl.classList.add('down');
    statusEl.textContent = 'サーバーに接続できません';
  };
}

refresh().then(listen);
