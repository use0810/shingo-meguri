# 新郷観光アプリ サーバー（AWS）

アプリが電波のあるときだけ使う、小さな API です。AWS の東京リージョンに CloudFormation で作ります。

| API | 役割 |
|---|---|
| `POST /redeem` | クーポンを「消費済み」にするときの照合。端末ごと・特典ごとに1回だけ記録する（2回目は 409） |
| `POST /events` | QR の読み取り記録（日付・時台・地点）を受け取る。同じ端末・地点・日付は1件にまとまる |

構成：API Gateway（HTTP API）→ Lambda（Node.js 22）→ DynamoDB（1つの表）。流量制限は 10 回/秒（瞬間 20 回）。

## 扱うデータ

- 端末ID：アプリが ANDROID_ID（Android）またはキーチェーンに保存した乱数（iPhone）をアプリ固有の値と混ぜて SHA-256 にしたもの。元の値はサーバーに届かない
- 読み取りの日付・時台・地点、クーポンの種類と利用日時、iPhone / Android の別
- 氏名・連絡先・位置情報などの個人情報は扱わない

## テスト

```sh
node --test server/api.test.js
```

`template.yaml` の Lambda のコードをそのまま読み込み、DynamoDB を差し替えて動かします。アプリ側の地点一覧（`app/lib/logic.dart`）とサーバー側の一覧がずれていないかも確かめます。

## 作る（デプロイ）

```sh
# テスト配信用
aws cloudformation deploy --region ap-northeast-1 \
  --stack-name shingo-meguri-staging \
  --template-file server/template.yaml --capabilities CAPABILITY_IAM

# 本番用
aws cloudformation deploy --region ap-northeast-1 \
  --stack-name shingo-meguri \
  --template-file server/template.yaml --capabilities CAPABILITY_IAM

# API の URL と表の名前を確認
aws cloudformation describe-stacks --region ap-northeast-1 \
  --stack-name shingo-meguri --query "Stacks[0].Outputs" --output table
```

`ApiUrl` をアプリのビルド時に `--dart-define=SHINGO_API=<ApiUrl>` で渡します。

- 表には削除保護と Retain を付けているので、スタックを消しても記録は残ります。消すときは削除保護を外してから手で消します。
- AWS Budgets で月1,000円の予算アラートを作っておくと安心です（想定は月数十〜数百円）。

## 役場への報告（利用状況の集計）

```sh
aws dynamodb scan --region ap-northeast-1 \
  --table-name <TableName> --output json > records.json
node server/report.js records.json report/
```

`report/` に次のファイルができます（CSV は Excel でそのまま開けます）。

| ファイル | 内容 |
|---|---|
| `00_要約.txt` | 期間、端末数、読み取り件数、人気スポット、よく使われる曜日・時間帯、クーポン利用数 |
| `01_月別サマリー.csv` | 月ごとの端末数（初めて・リピーター）、のべ来訪日数、読み取り件数、平均スポット数、全6か所達成、クーポン利用、iPhone / Android |
| `02_スポット別.csv` | スポット×月の読み取り数、訪れた端末数と割合 |
| `03_曜日別.csv` | 曜日ごとの読み取り件数・のべ来訪日数 |
| `04_時間帯別.csv` | 0〜23時台の読み取り件数と割合 |
| `05_日別.csv` | 日ごとの端末数・読み取り件数（イベント日の比較用） |
| `06_回遊.csv` | 1回の来訪で回ったスポット数の分布と、よく一緒に回られる組み合わせ |
| `07_来訪日数.csv` | 何日にわたって来たか（1日・2日・3日・4日以上） |

`records.json` には端末IDのハッシュが入っているので、役場には `report/` だけを渡し、作業後に削除してください。
