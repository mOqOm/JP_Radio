# JP Radio 開発者向け資料

コードの構成、処理の流れ、変更時に守ることをまとめた資料です。画面、再生の動作、設定は [機能仕様書](FEATURES.md)、開発の始め方は [CONTRIBUTING.md](../CONTRIBUTING.md) を参照してください。

| 章 | 内容 |
|---|---|
| [全体像](#全体像) | [構成(MVC)](#構成mvc)、[内部サーバー](#内部サーバー) |
| [処理の流れ](#処理の流れ) | [起動](#起動)、[ブラウズ画面の表示](#ブラウズ画面の表示)、[検索](#検索)、[番組を選んでから再生するまで](#番組を選んでから再生するまで)、[ライブ再生](#ライブ再生)、[シーク](#シーク)、[お気に入り](#お気に入り)、[設定の変更](#設定の変更)、[通信に失敗した時](#通信に失敗した時) |
| [radikoの仕様](#radikoの仕様) | [放送日と時刻](#放送日と時刻)、[局ID](#局id)、[番組検索API](#番組検索api) |
| [コードの決まり](#コードの決まり) | [ファイルとコードの名前](#ファイルとコードの名前)、[メッセージID](#メッセージid)、[変えてはいけない名前](#変えてはいけない名前)、[ビルドと依存パッケージ](#ビルドと依存パッケージ)、[資料の直し方](#資料の直し方) |

## 全体像

### 構成(MVC)

画面はVolumioが描画するため、このプラグインのViewは「Volumioに渡す表示データの組み立て」を指します。

| 役割 | 場所 | 内容 |
|---|---|---|
| Model | `src/lib/services/` | radikoとの通信、番組表や再生位置の保存、ffmpegの管理 |
| Model | `src/lib/models/` | データの型 |
| Model | `src/lib/logic/` | 通信や状態を持たない判定・選択の処理 |
| View | `src/lib/views/` | 局一覧・番組表・再生中の曲情報・番組情報モーダルの表示データ。渡されたデータの整形だけを行い、通信や再生の制御はしない |
| Controller | `src/index.ts` | Volumioからの呼び出しの受付 |
| Controller | `src/lib/controllers/` | 内部サーバーと再生の制御 |
| 共通 | `src/lib/utils/`、`src/lib/consts/`、`src/lib/types/` | 汎用の処理、定数、外部ライブラリの型定義 |

音声は、ffmpegがradikoから受信し、内部サーバーを通してMPDに渡します。

```mermaid
flowchart LR
  user([利用者]) --> volumio[Volumio]
  volumio --> index

  subgraph plugin[JP Radio]
    index["Controller<br>index.ts"] --> radio["Controller<br>radio-controller.ts<br>(内部サーバー)"]
    index --> view["View<br>views/"]
    radio --> view
    radio --> program["Model<br>program-service.ts"]
    radio --> radiko["Model<br>radiko-service.ts"]
    radio --> session["Model<br>stream-session-service.ts"]
    session --> radiko
  end

  index -->|再生の指示| mpd[MPD]
  mpd -->|音声を要求| radio
  radiko -->|起動| ffmpeg[ffmpeg]
  program -->|番組表| server[(radiko)]
  radiko -->|認証・局一覧| server
  ffmpeg -->|音声を受信| server
  linkStyle default stroke:#888
```

### 内部サーバー

- MPDとffmpegだけが使うため、`127.0.0.1` で待ち受け、他の端末からの接続は受け付けません。
- `/radiko/medialist-proxy` は、ffmpegがプレイリストを再取得する時に認証ヘッダーを引き継がないため、代わりに付けて中継します。中継するのは、プラグイン自身が取得したURLだけです。

## 処理の流れ

### 起動

内部サーバーの待ち受けと、radikoからの取得は並行して進みます。取得を待たずに起動を終えるのは、Volumioの起動待ちが時間切れになるのを防ぐためです。

```mermaid
flowchart TD
  start([onStart]) --> listen["内部サーバーが<br>127.0.0.1で待ち受け"] --> done([起動完了])
  start --> account{"アカウントの<br>設定がある?"}
  account -->|ある| login[ログイン]
  account -->|ない| stations
  login -->|"成功・失敗とも"| stations["認証トークンと<br>局一覧を取得"]
  stations -->|失敗| wait["間隔を延ばしながら待つ<br>(5秒〜5分)"] --> account
  stations -->|成功| programs[番組表を取得]
  programs --> failed{"失敗した<br>エリアがある?"}
  failed -->|ある| retry["失敗したエリアだけ再取得<br>(1分〜30分間隔)"] --> failed
  failed -->|ない| ready([番組情報がそろう])
  linkStyle default stroke:#888
```

ログインが通信の失敗で終わった場合は、未ログインのまま局一覧と番組表を取得し、ログインだけを後から再試行します。アカウントを拒否された場合は再試行しません。

### ブラウズ画面の表示

番組表を開いた時の例です。メモリ上に無い日と「今日」だけをradikoから取得します。

```mermaid
sequenceDiagram
  actor user as 利用者
  participant volumio as Volumio
  participant index as index.ts
  participant radio as RadioController
  participant program as ProgramService
  participant radiko as radiko
  participant view as BrowseView

  user->>volumio: 局を選ぶ
  volumio->>index: handleBrowseUri(radiko/timetable/局ID)
  index->>radio: stationTimetable()
  radio->>program: findProgramsInRange()
  program-->>radio: メモリ上の番組
  opt メモリ上に無い日、または今日
    radio->>program: getStationProgramsForDates()
    program->>radiko: 日別の番組表を取得
    radiko-->>program: XML
    program-->>radio: 番組
  end
  radio->>view: timetable(番組)
  view-->>radio: 表示データ
  radio-->>index: 表示データ
  index-->>volumio: 表示データ
  volumio-->>user: 番組表を表示
```

番組表のデータは次のように扱います。

- メモリ上のDBに保存し、再起動すると消えます。放送が終わった番組は、定期更新の時に削除します。
- DBに無い番組は、局と日付を指定してサーバーから取得します。
- 取得した日の番組表は丸ごと置き換えます。延長や時刻変更の後に、古い番組が残らないようにするためです。
- 番組のIDは「局ID + radikoの番組ID + 放送開始日時」です。長時間番組は1時間ごとに区切られ、radikoの番組IDが同じになることがあるためです。

### 検索

局はメモリ上の一覧から、番組はradikoの番組検索で探します。番組の検索に失敗しても、局の結果は表示します。

```mermaid
sequenceDiagram
  actor user as 利用者
  participant index as index.ts
  participant radio as RadioController
  participant program as ProgramService
  participant radiko as radiko
  participant view as BrowseView

  user->>index: search(キーワード)
  index->>radio: search()
  radio->>radio: 局名が一致する局を探す
  par 放送中・これからの番組
    radio->>program: searchPrograms(future)
    program->>radiko: 番組検索
    radiko-->>program: 番組
    program-->>radio: 番組
  and タイムフリーの番組
    radio->>program: searchPrograms(past)
    program->>radiko: 番組検索
    radiko-->>program: 番組
    program-->>radio: タイムフリーで聴ける番組
  end
  radio->>view: 局と番組
  view-->>radio: 表示データ
  radio-->>index: 表示データ
  index-->>user: 検索結果
```

### 番組を選んでから再生するまで

```mermaid
flowchart TD
  select([局・番組を選ぶ]) --> mode{"設定<br>「ブラウズ設定」"}
  mode -->|番組情報を表示| modal[番組情報モーダル]
  mode -->|直接再生| kind
  modal -->|配信前の番組| noplay["再生ボタンを出さない<br>7日先まではお気に入りに登録できる"]
  modal -->|再生ボタンを押す| kind{"ライブ局?<br>番組?"}
  kind -->|ライブ局| live[ライブ再生]
  kind -->|番組| status{放送状態}
  status -->|配信前| toast["メッセージを表示して<br>ライブ再生"]
  status -->|放送中| chase[番組の頭から追っかけ再生]
  status -->|放送終了| timefree[タイムフリー再生]
  linkStyle default stroke:#888
```

追っかけ再生とタイムフリー再生は同じ処理で、途中まで聴いた番組なら続きから再生します。

再生位置は設定ファイルと同じ場所の `history.json` に保存します。SDカードへの書き込みを減らすため、再生中の保存は1分に1回です。

### ライブ再生

```mermaid
sequenceDiagram
  participant index as index.ts
  participant mpd as MPD
  participant radio as RadioController<br>(内部サーバー)
  participant session as StreamSession
  participant service as RadikoService
  participant ffmpeg as ffmpeg
  participant radiko as radiko

  index->>mpd: stop / clear / add URL / play
  mpd->>radio: GET /radiko/play/局ID
  radio->>session: start()
  session->>service: play()
  service->>radiko: プレイリストのURLを取得
  radiko-->>service: URL
  Note over service,radiko: 取得できなければ、認証し直して再試行する
  service->>ffmpeg: 起動
  session-->>radio: 再生開始を通知
  Note over radio: 3秒後と、その後1分ごとに<br>曲情報を確認し、必要ならVolumioへ反映する

  loop 再生が終わるまで
    ffmpeg->>radio: GET /radiko/medialist-proxy
    radio->>service: fetchMedialist()
    service->>radiko: 認証ヘッダーを付けて取得
    radiko-->>service: プレイリスト
    service-->>radio: プレイリスト
    radio-->>ffmpeg: プレイリスト
    ffmpeg->>radiko: 音声データを取得
    radiko-->>ffmpeg: 音声データ
    ffmpeg-->>mpd: 内部サーバー経由で音声を流す
  end

  mpd-xradio: 停止(接続を切る)
  radio->>session: 切断を検知
  session->>ffmpeg: 終了させる
```

タイムフリー再生では、`/radiko/play/局ID?ft=開始&to=終了` を使います。1.0倍以外の速度では、ffmpegが速度を変換します。

### シーク

radikoの音声は途中の位置に移動できないため、開始位置を付けたURLで再生し直します。

```mermaid
sequenceDiagram
  actor user as 利用者
  participant index as index.ts
  participant radio as RadioController
  participant mpd as MPD

  user->>index: seek(位置)
  index->>mpd: 再生中のURLを確認
  mpd-->>index: URL
  alt タイムフリー・追っかけ再生
    index->>radio: 速度を考慮して番組内の位置に換算
    radio-->>index: 番組内の位置
    index->>mpd: 位置を付けたURLを追加し、元の項目を削除
    mpd->>radio: GET /radiko/play/局ID?ft=…&to=…&seek=秒
  else ライブで過去方向
    index->>radio: 放送中の番組の開始・終了時刻を確認
    radio-->>index: 開始・終了時刻
    index->>mpd: 追っかけ再生のURLを追加し、元の項目を削除
    mpd->>radio: GET /radiko/play/局ID?ft=…&to=…&seek=秒
  else ライブで未来方向
    index->>radio: シークバーを元の位置に戻す
    index-->>user: 移動できない
  end
```

Volumioの再生位置と長さは、実際の経過時間で扱います。2.0倍なら60分番組の長さは30分と表示し、番組内の位置には速度を掛けて換算します。

### お気に入り

Volumioの「radio-favourites」に、再生用のURL(`http://localhost:<ポート>/radiko/play/<局ID>`)で保存します。解除はURLの完全一致で行われるため、起動時とサービスポートの変更時に、古いポートやBrowse画面用のURLで保存された項目を現在の形に書き換えます。

### 設定の変更

すべての設定を、プラグインを再起動せずに反映します。次の2つは、切り替えに失敗しても元の状態で動き続けるようにしています。

- **サービスポート:** 新しいポートで待ち受けできてから切り替え、お気に入りと再生キューのURLを書き換えます。再生中のffmpegは元のポートからプレイリストを取得し続けるため、元のポートは再生が終わるまで閉じません。ポートの競合で起動できていない場合だけ、プラグインを起動し直します。
- **アカウント:** 新しい`RadikoService`でログインし、局の一覧を取得できてから差し替えます。再生中のものは、元の`RadikoService`を使い続けます。通信に失敗した場合は、間隔を延ばしながら再試行します。

### パスワードの保存

radikoのパスワードは、[secret-store.ts](../src/lib/utils/secret-store.ts) で暗号化(AES-256-GCM)して `config.json` に保存します。鍵は機器ごとに作り、同じ場所の `secret.key` に置きます。

- 設定ファイルだけが流出しても読めないようにするためのものです。ログインのたびに元のパスワードが必要なので、本体に管理者として入れる人からは守れません。
- 平文で保存された以前の設定は、起動時に暗号化し直します。
- `secret.key` を失うと復号できないため、設定画面でパスワードを入力し直す必要があります。v4.1.0以前に戻した場合も同じです。
- パスワードは、設定画面へ渡しません。

### 通信に失敗した時

| 場面 | 再試行の間隔 | 終了条件 |
|---|---|---|
| 起動時の局一覧の取得 | 5秒から倍に延ばし、最大5分 | 成功するまで続ける |
| 起動時のログイン(通信に失敗した場合のみ) | 5秒から倍に延ばし、最大5分 | 成功するか、アカウントを拒否されるまで続ける |
| 番組表の取得 | 1分から倍に延ばし、最大30分 | 失敗したエリアが無くなるまで続ける |
| ライブの再接続 | 1秒から倍に延ばし、最大30秒 | 連続10回失敗したら再生を終える |

radikoへの通信は、1回につき15秒で打ち切ります。ffmpegを起動できない場合も、ライブの再接続の失敗として数えます。

#### ffmpegが終了した時

ライブ配信では、ffmpegが数十秒おきに正常終了することがあります。MPDとの接続を保ったまま起動し直し、10秒以上動いていれば失敗とみなさず、500ミリ秒後に接続し直します。

```mermaid
flowchart TD
  exit([ffmpegが終了]) --> stopped{"MPDが<br>接続を切った?"}
  stopped -->|はい| finish1([再生終了])
  stopped -->|いいえ| type{再生の種類}
  type -->|タイムフリー| finish2([再生終了])
  type -->|ライブ| stable{"10秒以上<br>動いていた?"}
  stable -->|はい| restart1(["失敗回数を0に戻し、<br>500ミリ秒後に起動し直す"])
  stable -->|いいえ| limit{"10回<br>続けて失敗?"}
  limit -->|はい| finish3([再生終了])
  limit -->|いいえ| restart2(["1〜30秒待って<br>起動し直す"])
  linkStyle default stroke:#888
```

## radikoの仕様

radikoの仕様は公式に公開されたものではなく、実際の応答から確認した内容です。

### 放送日と時刻

#### 1日の区切りは5時

radikoの番組表は、**5:00から翌5:00まで**を1日分として扱います。2027/01/01に関東(JP13)と関西(JP27)の番組表を取得し、全局がこの区切りであることを確認しました。

0時から5時までの番組は前日の放送日に属し、プラグイン内では24時以降の表記(ラジオ時間)で扱います。

| 実際の時刻 | 放送日 | ラジオ時間 |
|---|---|---|
| 2027/01/01 04:59 | 2026/12/31 | `20261231285900` |
| 2027/01/01 05:00 | 2027/01/01 | `20270101050000` |

「今日」を求める時に実際の日付を使うと、0時から5時の間だけ翌放送日になってしまいます。必ず [radio-time.ts](../src/lib/utils/radio-time.ts) の関数を使ってください。

| 関数 | 用途 |
|---|---|
| `getCurrentRadioDate()` | 画面に出す「今日」。配信遅延を差し引く |
| `getBroadcastDate()` | 番組表の定期更新。5:00ちょうどに新しい放送日を返すよう、遅延を差し引かない |
| `getCurrentRadioTime()` | 現在のラジオ時間。番組の放送状態の判定に使う |
| `toRadioTime()` / `fromRadioTime()` | 実時刻とラジオ時間の相互変換。radikoの再生APIには実時刻を渡す |

時刻は本体のタイムゾーンによらず日本時間で計算します。番組表の定期更新(日本時間の5、11、17、23時)は、cronが本体のタイムゾーンで動くため、30分ごとに日本時間を確認して実行します。

#### 配信遅延

ライブ配信は実際の放送より約20秒遅れます。この値は設定画面の「ネットワーク遅延」で変更できます。

### 局ID

FM802のIDは、全局一覧では `FM802`、エリア別の一覧では `802` です。プラグイン内では `802` にそろえます。

### 番組検索API

`https://radiko.jp/v3/api/program/search` を使います。2027/01/01に実際の応答で確認した内容です。

| パラメータ | 内容 |
|---|---|
| `key` | キーワード。番組名のほか、出演者や番組の説明も対象 |
| `filter` | `past` は放送終了(新しい順)、`future` は放送中とこれから(早い順) |
| `station_id` | 局ID。繰り返し指定できる(全111局の指定も可)。FM802は `802` |
| `row_limit` | 1回の件数。50件で動作を確認し、300件はエラーになった |
| `page_idx` | 0から始まるページ番号 |

- `ts_in_ng` と `ts_out_ng` がどちらも2の番組(NHKなど)は、タイムフリーで聴けないとみなして検索結果から除きます。
- 制限時間は5秒です。失敗しても、局の検索結果は表示します。
- お気に入りの最新回も、この検索で同じ局・同じ番組名の回を探します。番組名が回ごとに変わる番組は見つかりません。

## コードの決まり

### ファイルとコードの名前

| 対象 | 規則 | 例 |
|---|---|---|
| ファイル | kebab-case。末尾に役割を付ける(`-controller`、`-service`、`-model`、`-view`) | `program-service.ts` |
| クラス、インターフェース、型 | PascalCase。クラス名はファイル名と対応させる | `ProgramService` |
| 変数、関数、メソッド、引数 | camelCase | `findProgram` |
| ファイル直下の変わらない定数 | UPPER_CASE | `SEARCH_TIMEOUT_MS` |
| クラスの外に公開しないメソッド | `#` を付ける(以前からのコードには `private` もある) | `#resolveResume` |
| テスト | 対象のファイル名 + `.test.ts`。`test/` の中を `src/` と同じ構成にする | `program-service.test.ts` |

- 変数は `const` を基本とし、再代入する時だけ `let` を使います。`var` は使いません。
- 時間や量を表す名前には、単位を付けます(`positionSec`、`timeoutMs`)。
- `index.ts` の `ControllerJpRadio` は、Volumioプラグインの慣例に合わせた例外です。
- radikoの応答をそのまま写す型のプロパティは、radiko側の名前(snake_case)を使います。

変数や型の大文字・小文字の使い分けと `var` の禁止は、`npm run lint` で確認します。

### メッセージID

画面やログに出す文言は、コードに直接書かず、`i18n/` にIDを付けて登録します。

**ログ(`log_messages.*.ini`)** のIDは、`<ファイル略号>_<レベル><3桁の連番>` です。たとえば `PRG_E008` は、`program-service.ts` が出すエラーの8番です。

| 略号 | ファイル |
|---|---|
| `IDX` | `src/index.ts` |
| `RCT` | `src/lib/controllers/radio-controller.ts` |
| `RDK` | `src/lib/services/radiko-service.ts` |
| `PRG` | `src/lib/services/program-service.ts` |
| `SES` | `src/lib/services/stream-session-service.ts` |

| レベル | 出力方法 | 使う場面 |
|---|---|---|
| `I` | `logger.info` | 動作の記録 |
| `W` | `logger.warn` | 想定内の問題。代わりの動作で続けられる |
| `E` | `logger.error` | 処理の失敗 |

- 新しいIDは、同じ略号とレベルの最後の番号の次を使います。欠番は、過去のログと混同しないよう再利用しません。
- 略号は、そのファイルだけで使います。ログを出すファイルを増やす時は、3文字の略号を決めて上の表に加えます。

**画面の文言** のIDは、`<使う場所>_<内容>` をUPPER_SNAKE_CASEで付けます。

| ファイル | 使う場所 | 主な先頭の語 |
|---|---|---|
| `push_messages.*.ini` | 通知、ダイアログ | `ERROR_`、`WARNING_`、`PROGRAM_`、`FAVOURITE_`、`ACCOUNT_`、`RESTART_` |
| `browse_texts.*.ini` | ブラウズ画面、番組情報、再生画面 | `BROWSE_LABEL_`(メニュー)、`BROWSE_TITLE_`(一覧の見出し)、`BROWSE_BUTTON_`(日送り)、`PROGINFO_`(番組情報)、`PLAYBACK_`(再生画面) |
| `strings_*.json` | 設定画面 | 設定項目の名前 + `_LABEL`、`_DESC`、`_DOC` |

- 日本語と英語の両方に、同じIDを登録します。
- 文中に入れる値は `{0}`、`{1}` と書きます。

登録漏れと、略号・レベルの間違いは `npm test` で確認します。

### 変えてはいけない名前

次の設定キーは利用者の設定ファイルに保存されています。変更すると設定が初期値に戻るため、コード内の変数名と違っていてもそのまま使います。

| 設定キー | コード内の名前 | 意味 |
|---|---|---|
| `browseMode1` | `liveBrowseMode` | ライブ局を選んだ時の動作 |
| `browseMode2` | `timeFreeBrowseMode` | タイムフリー番組を選んだ時の動作 |

値はどちらも、`type1` が直接再生、`type2` が番組情報モーダルの表示です。

### ビルドと依存パッケージ

Raspberry Piなどでも軽く動くよう、`npm run build` で依存パッケージも含めて1ファイルにまとめます。Volumioに `node_modules` は配置しません。

```mermaid
flowchart LR
  check["型チェック"] --> bundle["bundle.js<br>(esbuild)"]
  bundle --> js["dist/index.js"]
  bundle --> license["dist/THIRD_PARTY_LICENSES.txt"]
  bundle --> map["dist/index.js.map<br>(配置しない)"]
  js --> finalize[finalize.sh]
  license --> finalize
  other["i18n/、UIConfig.jsonなど"] --> finalize
  finalize --> dir[("/data/plugins/<br>music_service/jp_radio")]
  linkStyle default stroke:#888
```

- **依存の追加:** 標準の機能や短いコードで済むものには、パッケージを追加しません。追加する時は、`npm run bundle` の前後で `dist/index.js` の大きさを比べてください。
- **ライセンス:** まとめたファイルに含まれるため、GPLなど、このプラグインのMITライセンスと両立しないものは使えません。各パッケージのライセンスは `dist/THIRD_PARTY_LICENSES.txt` に自動でまとめます。
- **プラグイン情報:** 名前、バージョン、変更点の要約、接続先のホストなどは [volumio-plugin.json](../volumio-plugin.json) に書きます。Volumioが読む `package.json` にも同じ値が必要で、ずれていると `npm test` が失敗します。リリースのたびに `version` と `changelog`(英語)を更新し、接続先が増えたら `network` に加えます。
- **公式の検査:** `npx --package=@volumio/plugin-sdk volumio-plugin check .` で、[Volumioの規則](https://developers.volumio.com/plugins/reference/rules)に合っているかを確認できます。
- **アイコン:** ブラウズ画面の入口には、Volumioの規則に合わせて512×512の `app_radiko.png` を使います。`app_radiko.svg` は、画像の無い番組に使うほか、登録済みのお気に入りからも参照されるため、削除しません。
- **設定ファイル:** [plugin-config.ts](../src/lib/utils/plugin-config.ts) で読み書きします。以前使っていた `v-conf` と同じ形式なので、形式を変えると保存済みの設定を読めなくなります。

### 資料の直し方

機能や設定を変えたら [機能仕様書](FEATURES.md) を、処理や設計を変えたらこの資料を、同じコミットで直します。
