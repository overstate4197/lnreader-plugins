# LNReader ハーメルン拡張

小説投稿サイト「ハーメルン」（https://syosetu.org）を LNReader で読むためのプラグインです。

## できること

- 検索
- ランキング（総合・日間/週間/月間/四半期/年間/累計、完結累計、相対評価、新作、ルーキー、二次創作、オリジナル、短編）
- 小説情報・章一覧・本文（前書き・後書きを含む）の取得

## LNReader への登録

LNReader の「プラグイン」→「リポジトリ追加」から、次の URL を登録してください。

```
https://raw.githubusercontent.com/overstate4197/lnreader-plugins/master/lnreader-hameln/plugins.min.json
```

## ファイル

| ファイル | 内容 |
| --- | --- |
| `hameln.ts` | プラグインのソースコード（TypeScript） |
| `hameln.js` | LNReader が読み込むコンパイル済みプラグイン |
| `plugins.min.json` | LNReader のプラグインリポジトリ用インデックス |

## 注意

- ハーメルンの仕様変更により動作しなくなる場合があります。
- 18禁作品の表示切り替えは行わず、常に `over18=off` で取得します。
