# Copilotモデル運用

## 目的

このファイルは、共有Agentで指定するモデルの現在の既定方針と、
変更履歴を記録する場所です。複数人が同一プロジェクトで作業しても
モデル経路が個人設定によって変わらないよう、`.github/shared/agents/` の
frontmatterへ `model` と `model-policy` を設定します。

この文書は設定の正本と変更記録を担い、実際の強制は共有Agentのfrontmatterで
行います。個人のモデルピッカーによる暗黙の上書きを既定にはしません。

## 現在の既定

最終確認日: 2026-12-30

| 役割 | 既定モデル | policy | tools | 変更時の判断基準 |
| --- | --- | --- | --- | --- |
| Direct | セッションで選択 | — | — | 要件解釈、直接作業 |
| `conductor` | Copilot Fusion (`fusion`) | `preferred` | 制限なし | 要件解釈、工程判断、複数ファイルの設計・調査 |
| `implementer` | Copilot Fusion (`fusion`) | `required` | 制限なし | 承認済み仕様に基づく範囲限定の実装 |
| `verifier` | Copilot Fusion (`fusion`) | `required` | read、search、execute | テスト、build、証拠収集、仕様対応の確認 |
| `architect` | Copilot Fusion (`fusion`) | `required` | read、search | 高リスク変更の設計判断 |
| `reviewer` | Copilot Fusion (`fusion`) | `required` | read、search、execute | 高リスク変更の独立レビュー |

品質を維持しつつSonnet 5.6のクレジット消費を抑えるため、Fusionを試行します。
約1か月の利用で、MAI Code 2とMAI Code 2 Flashはゲーム制作に向かないと判断しました
（利用者の評価）。Fusionの品質・消費量は未計測です。

仕様が未確定、失敗の影響が大きい、2回以内の再試行で解決しない場合は、
軽量モデルを直接使い続けず、Direct / Conductorまたは独立レビューを担う
モデルへ引き上げます。

## `required` の実際の挙動

`model-policy` の省略時は `preferred` で、指定モデルが使えない場合は親セッションの
モデルへ代替します。`required` は代替しないため、モデルの提供終了、契約プラン、
組織ポリシーで指定モデルが使えない環境では、そのAgentは動作しません。
唯一の窓口である `conductor` は、経路全体が止まらないよう `preferred` にします。
代替はエラーにならないため、実際のモデルを代表タスクで確認してください。
テンプレートを別の契約環境へ配布する場合は、利用可能モデルを先に確認してください。

`implementer` と `reviewer` は同じFusion経路を指定するため、独立した判断を
保証できません。重大な変更では人のレビューを追加してください。`tools` の制限は編集
ツールを外すもので、`execute` を使ったファイル書き換えは防げません。

`verify-shared-agent.mjs` はfrontmatterの指定値と、サブモジュールの内容が固定commitと
一致することを検査します。モデルが利用可能かどうか、実際に選ばれたかどうかは
検査しません。`fusion` は手元のSDKでCopilot FusionのセッションモデルIDとして
記載されていますが、Agentのfrontmatterと子Agentで利用できるかは未確認です。
代表タスクでAgentの起動と実際の経路を確認してください。

## 変更方法

1. 変更前のモデルと変更後のモデルを決める。
2. 変更理由、期待する品質・コスト効果、試行期間を記録する。
3. `.github/shared/agents/` の対象Agentで `model` と `model-policy` を更新する。
4. 代表タスクで実際に選ばれたモデルと結果を確認する。
5. 変更を維持する場合は「変更履歴」と「現在の既定」を更新する。

`required` は指定されたモデル経路を要求する設定です。別の運用を採用する場合は、
対象Agentの `model-policy` を意図的に変更または解除し、理由、適用期間、
解除条件を変更履歴へ記録します。

カスタムAgentとしてユーザーが選択できるのは `conductor` だけです。
`implementer`、`verifier`、`architect`、`reviewer` は
`user-invocable: false` とし、`conductor` からのみ委任します。

## 検証項目

モデル変更後の代表タスクでは、少なくとも次を記録します。

- 指定モデルが実際に使われたか
- 親と子それぞれの呼び出し回数
- 入力・出力トークンと総クレジット
- 再試行回数とエスカレーション
- タスク完了時間
- テスト、build、typecheck、lintの結果
- 人手介入量と品質上の制約

## 変更履歴

| 日付 | 変更者 | 変更内容 | 理由 |
| --- | --- | --- | --- |
| 今回 | 人間（Agentが変更案を作成） | 全Agentの指定を Copilot Fusion (`fusion`) に変更。policyとtoolsは維持 | Sonnet 5.6の消費を抑える試行。代表タスクで品質・コストとAgentの利用可否を確認するまで継続し、利用不能または品質不足なら再検討する |
| 2026-12-30 | 人間（Agentが変更案を作成） | 全Agentを Claude Sonnet 5.6 へ変更し、`verifier` / `architect` / `reviewer` の `tools` を制限 | MAI Code系はゲーム制作で誤りが多かった。レビューは同じモデルになるため、重大な変更は人が確認する |
| 2026-12-30 | 人間（Agentが変更案を作成） | `conductor` を Claude Sonnet 5.6（`preferred`）へ変更 | 工程とリスクの判断の誤りを減らし、窓口の停止を避ける。品質とコストは未計測 |
| 2026-11-23 | 人間 | 初版。Direct/設計をMAI Code 2、まとまった実装/検証をMAI Code 2 Flashとし、共有Agentへ `model-policy: required` を適用。Agent名から `game-` を除去し、`conductor` のみをユーザー選択可能に変更 | 複数人でも同じ既定モデルと委任経路を再現し、利用者の選択対象を単一窓口にする |
