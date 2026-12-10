# データの保存先

アプリ識別子は `io.github.onigiristake.dbclient` です。

| 内容                                       | 場所                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 接続定義（パスワードは含まない）・設定     | macOS: `~/Library/Application Support/io.github.onigiristake.dbclient/`、Windows: `%APPDATA%\io.github.onigiristake.dbclient\` |
| 履歴・保存クエリ・アプリ専用の known_hosts | 同上                                                                                                                           |
| パスワード・パスフレーズ                   | macOS: キーチェーン、Windows: 資格情報マネージャー（サービス名 `io.github.onigiristake.dbclient`）                             |
| ログ                                       | macOS: `~/Library/Logs/io.github.onigiristake.dbclient/`、Windows: `%LOCALAPPDATA%\io.github.onigiristake.dbclient\logs\`      |

以前の識別子 `onigiristake.dbclient` で保存したデータは引き継ぎません。不要なら、上の表の `io.github.onigiristake.dbclient` を `onigiristake.dbclient` に読み替えた場所（フォルダと、キーチェーン・資格情報マネージャーの項目）を手で削除してください。

ログには SQL の本文とパスワードを出しません。履歴には SQL の本文が残るため、設定で記録をやめたり消去したりできます。
