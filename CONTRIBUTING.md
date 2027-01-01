# 開発への参加 / Contributing

不具合の報告や改善の提案は[Issue](https://github.com/mOqOm/JP_Radio/issues)へお願いします。脆弱性は公開せず、[SECURITY.md](SECURITY.md)の手順で報告してください。

Please use [Issues](https://github.com/mOqOm/JP_Radio/issues) for bugs and suggestions. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## 確認方法 / Checks

Node.js 20.5.1以上が必要です。Pull Requestを出す前に、次のすべてが通ることを確認してください。

Node.js 20.5.1 or later is required. Make sure all of these pass before opening a pull request.

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run bundle
```

`npm run lint` はLinux、macOS、WSLなどのシェルで実行してください。

Run `npm run lint` from a Linux, macOS or WSL shell.

依存パッケージを変更した時は、`package-lock.json` も一緒にコミットしてください。

Commit `package-lock.json` together with any dependency change.

> **注意 / Warning**: `npm run build` は `/data/plugins/music_service/jp_radio` を削除して作り直します。Volumioの実機以外では実行しないでください。
> `npm run build` deletes and recreates `/data/plugins/music_service/jp_radio`. Run it only on a Volumio device.

## コードの決まり / Code conventions

機能仕様は [docs/FEATURES.md](docs/FEATURES.md)、変更時に守ることは [docs/SPEC.md](docs/SPEC.md)、処理の流れの図は [docs/FLOW.md](docs/FLOW.md) にまとめています。 / See [docs/FEATURES.md](docs/FEATURES.md) for features, [docs/SPEC.md](docs/SPEC.md) for constraints, and [docs/FLOW.md](docs/FLOW.md) for diagrams (all in Japanese).

- `var` は使わず、再代入しない変数は `const` にします。 / Use `const`, or `let` when reassigning. Never use `var`.
- 変数名は役割が分かるものにします(`task1` のような連番は避ける)。 / Use descriptive names, not numbered ones such as `task1`.
- 画面やログの文言は `i18n/` の日本語と英語の両方に追加します。 / Add UI and log messages to both the Japanese and English files in `i18n/`.
- 利用者に影響する変更は `README.md` と `README_EN.md` の変更履歴に追記します。 / Add user-facing changes to the change logs in `README.md` and `README_EN.md`.
