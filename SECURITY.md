# セキュリティポリシー / Security Policy

## サポート対象 / Supported versions

修正は最新のリリースにのみ提供します。報告の前に、最新版でも発生するか確認してください。

Fixes are provided for the latest release only. Please check that the issue still occurs on the latest version before reporting.

## 脆弱性の報告 / Reporting a vulnerability

脆弱性は**公開のIssueやPull Requestには書かず**、GitHubの[非公開の報告フォーム](https://github.com/mOqOm/JP_Radio/security/advisories/new)からお知らせください。

Please **do not open a public issue or pull request** for a vulnerability. Use GitHub's [private reporting form](https://github.com/mOqOm/JP_Radio/security/advisories/new) instead.

次の情報があると調査が早く進みます。 / The following helps us investigate:

- プラグインとVolumioのバージョン / Plugin and Volumio versions
- 再現手順 / Steps to reproduce
- 想定される影響 / Expected impact

radikoのメールアドレス、パスワード、認証トークンは、報告にもログにも含めないでください。

Never include your radiko email address, password or authentication tokens in a report or in attached logs.

## 安全に使うために / Using the plugin safely

このプラグインは家庭内ネットワークでの利用を想定しています。Volumioやプラグインのサービスポート(初期値: 9000)を、ルーターのポート開放などでインターネットに公開しないでください。

This plugin is intended for use on a home network. Do not expose Volumio or the plugin's service port (default: 9000) to the internet, for example through port forwarding.
