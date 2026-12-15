#!/bin/sh
# 画面のスクリプトに、未定義の名前 (import の漏れや打ち間違い) が無いかを TypeScript で確かめる。
# 型は書いていないので型の指摘は無視し、名前に関するものだけを失敗にする。
#   TS2304/TS2552: 見つからない名前  TS2305: 無い export の import  TS2448/TS2454: 定義より前に使っている
out=$(tsc -p tsconfig.json 2>&1 | grep -E "error TS(2304|2552|2305|2448|2454):")
if [ -n "$out" ]; then
  echo "$out"
  exit 1
fi
echo "未定義の名前はありません"
