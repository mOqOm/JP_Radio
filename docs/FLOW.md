# JP Radio 処理の流れ

主な処理を図でまとめた開発者向けの資料です。時刻の扱いや再試行の間隔など、図の背景にある決まりは [開発者向け仕様](SPEC.md)、その他は [資料の一覧](README.md) を参照してください。

- [全体の構成](#全体の構成)
- [起動](#起動)
- [Browse画面の表示](#browse画面の表示)
- [検索](#検索)
- [番組を選んでから再生するまで](#番組を選んでから再生するまで)
- [ライブ再生](#ライブ再生)
- [ffmpegが終了した時](#ffmpegが終了した時)
- [シーク](#シーク)
- [ビルド](#ビルド)

## 全体の構成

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
```

## 起動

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
```

ログインが通信の失敗で終わった場合は、未ログインのまま局一覧と番組表を取得し、ログインだけを後から再試行します。アカウントを拒否された場合は再試行しません。

## Browse画面の表示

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

## 検索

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

## 番組を選んでから再生するまで

```mermaid
flowchart TD
  select([局・番組を選ぶ]) --> mode{"設定<br>「ブラウズ設定」"}
  mode -->|番組情報を表示| modal[番組情報モーダル]
  mode -->|直接再生| kind
  modal -->|配信前の番組| noplay["再生ボタンを出さない<br>7日先まではお気に入りに登録できる"]
  modal -->|再生ボタンを押す| kind{"ライブ局?<br>番組?"}
  kind -->|ライブ局| live[ライブ再生]
  kind -->|番組| status{放送状態}
  status -->|配信前| toast[メッセージを表示] --> live
  status -->|放送中| chase[番組の頭から追っかけ再生]
  status -->|放送終了| timefree[タイムフリー再生]
```

追っかけ再生とタイムフリー再生は同じ処理で、途中まで聴いた番組なら続きから再生します。

## ライブ再生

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

## ffmpegが終了した時

ライブ配信ではffmpegが正常終了することがあるため、MPDとの接続を保ったまま起動し直します。

```mermaid
flowchart TD
  exit([ffmpegが終了]) --> stopped{"MPDが<br>接続を切った?"}
  stopped -->|はい| finish([再生終了])
  stopped -->|いいえ| type{再生の種類}
  type -->|タイムフリー| finish
  type -->|ライブ| stable{"10秒以上<br>動いていた?"}
  stable -->|はい| reset[失敗回数を0に戻す] --> wait
  stable -->|いいえ| count[失敗回数を1増やす] --> limit{"10回<br>続けて失敗?"}
  limit -->|はい| finish
  limit -->|いいえ| wait["失敗回数に応じて待つ"]
  wait --> restart([ffmpegを起動し直す])
```

## シーク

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

## ビルド

`npm run build` は、依存パッケージも含めて1ファイルにまとめます。Volumioに `node_modules` は配置しません。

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
```
