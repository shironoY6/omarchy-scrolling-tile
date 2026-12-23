# omarchy-scrolling-tile

[English](README.md) | **日本語**

![スクロールストリップの動作例：フォーカス中のウィンドウがエリアを占有し、画面外のウィンドウがアクティベーション用の細片として左端から覗き、もう一方のモニターは干渉されていない](OST_demo.png)

X11/cinnamon 上で動く、Niri/hyprland みたいな横スクロールレイアウトを追加するエクステンションです。

Linux MintのままでOmarchyのhyprlandやNiriのスクロールモードを試せます。これはog-yona の `hyprmon` のフォークですが、本家のようにdwindleモードには対応しません。このエクステンションのスクロールモードはOmarchyに寄せています。

## ざっくり

- Super + L でスクロールタイルモードをオン（再度押すとオフ）。
- Super + 右クリックしながらウインドウのリサイズ。
- Super + Left/Rightでウィンドウ切り替え。
- Shift + Super + Left/Rightでウィンドウの配置入れ替え。ゴーストは対象外。
- Super + Fでフルスクリーンの切り替え。
- Super + EnterでOmarchyみたいにターミナル起動
- 最初のウィンドウは全画面を占有し、次のウィンドウで 50%:50% に分割され、その後は右へウィンドウが生成され続けます。一画面に一度に表示できるウィンドウの数は設定（初期設定は２）から変更可能。
- 画面からはみ出たウィンドウへの切り替えでは近いモニター端へスナップしますが、すでに全体が見えているウィンドウへは視点移動はしません。
- マルチモニター環境では、隣のモニターにはみ出るウィンドウはCinnamonとの干渉を避けるため、スクリーンショットから切り取った偽ウィンドウ（ゴースト）になります。一方、モニター間の境界ではなくワークスペースの端では実際のウィンドウのままはみ出ます。
- ゴースト以外にも、画面の端をクリックでその方向のウィンドウへ遷移します（オプションでON/OFF可）。

## インストール

依存性パッケージ

`sudo apt install gcc libx11-dev libxrandr-dev libxi-dev gettext` 

gcc と X11 ヘッダーがあればオプションの `hyprmon-edge` ヘルパー（画面端をクリック遷移用）をビルドし、`msgfmt` があれば日本語メニューなど`po/*.po`の翻訳をコンパイルします。

なくても英語設定メニューになり、画面端をクリック遷移が使えないだけです。


`./install.sh` — `~/.local/share/cinnamon/extensions/` へインストールします。

インストーラーの起動オプション
- `--symlink` — 開発モード：コピーではなくリポジトリをシンボリックリンク
- `--no-hotkeys` — `enableHotkeys` をオフ（キーレスエンジン）
- `--no-edge` — オプションの画面端クリックヘルパーをスキップ
- `--no-panel` — オプションのパネルアプレットをスキップ（下記参照）
- `--remove` — アンインストール


手動でのインストール：このレポジトリーフォルダを `~/.local/share/cinnamon/extensions/omarchy-scrolling-tile@shirono` としてシンボリックリンクし、拡張機能の設定で有効にしてください。

CLIツール：

`./tile-hookctl.sh status`
`./tile-hookctl.sh send <action> key=value`


## ショートカットと操作

ショートカットキーは以下全部オンですが、設定から解除（`enableHotkeys`）で解除できます。また、割り当てはエクステンションの設定ダイアログで変更できます。


| アクション | 既定 |
| --- | --- |
| ストリップ内で左 / 右のウィンドウへフォーカス | `Super+Alt+Left/Right` |
| 遷移：フォーカス + ポインタ移動 | `Super+Left/Right` |
| ストリップの順序を入れ替え | `Shift+Super+Left/Right` |
| フォーカス中の幅を拡大 / 縮小 | `Super+Ctrl+Left/Right` / `Shift+Super+Ctrl+Left/Right` |
| スクロールストリップ切替（このモニター） | `Super+L` |
| Reveal-edge（画面外のウィンドウをちょうど出す分だけ縮小） | `Super+Ctrl+R` |
| ターミナルをストリップ内に開く | `Super+Return` |
| タイル配置 / ギャップ切替（このワークスペース） | `Super+T` / `Super+G` |
| 強制再タイル配置 | `Shift+Super+T` |
| フォーカスモニターのストリップをリセット（順序は保持） | `Shift+Super+R` |
| フロート切替 / 全デフロート | `Super+V` / `Shift+Super+V` |
| フォーカス中のウィンドウの全画面切替（再度押すとストリップの元の位置に戻る） | `Super+F` |
| エンジンの状態を表示（通知） | `Shift+Super+S` |

**CinnamonがSuper+Left/Right**をウィンドウタイル（`push-tile-left/right`）に既に割り当てているのでCinnamonのショートカット設定から`push-tile-left/right` を空にするか、他のキーに変更して競合を解消する必要があります。

## 補助エクステンション — mac-keys

Cinnamonとの競合は補助プロジェクト [mac-keys](https://github.com/shironoY6/mac-keys) を入れることでも解消します。mac-keys はLinuxでもcmdキーでコピペや全選択などmacでよく使うショートカットが使えるようにするエクステンションです。

mac-keysはcinnamon-spicesには含まれていません。GitHubのリポジトリからインストールしてください。

上の表にあるショートカットキーは、このエクステンション（`enableHotkeys`、既定でオン）に組み込まれているため、mac-keysは必ずしも必要ありません。macレイアウトなキーボードを使っている場合、合わせて使うといいかもしれません。

mac-keysは基本的にこのエクステンションと同じキーボードショートカットを登録しますが、Cinnamonとの競合を防ぐため、フォーカスと順序入れ替えは

Shift+Super+Left/Right = フォーカス移動、Alt+Super+Left/Right = タイル内順序の入れ替え

となります。

mac-keysなしでも、このエクステンションの設定ダイアログで`focusLeft/RightHotkey`および`swapLeft/RightHotkey`を再割り当てすることも可能です。

いづれにしてもCinnamon側との競合を調整してください。

## ウィンドウの遷移の挙動、Omarchyとの違い

- Omarchy のスクロールタイルを完全に再現するのは無理だったので、私好みの魔改造になっています。
- **フォーカスルール：** 完全に映っているフォーカス中のウィンドウには何も動きません。Omarchyではマウスホバーですでに遷移が始まりますが、このエクステンションではクリックが必要です。はみ出ているウィンドウは、クリックでモニター端にスナップし、その他のウィンドウがその周囲に隙間なく並びます。
- **Reveal-edge（`Super+Ctrl+R`）：** 画面外のウィンドウの端の帯をちょうど出すのに必要な最小量だけ、見えているウィンドウを縮小します。拡大はしません。レイアウトがおかしくなったときの修復にも使えます。
- **リサイズは変化の方向へと他のウィンドウを押す：** Superを押しながら右クリックのドラッグでウィンドウのリサイズする時、他のウインドウはその方向へ押し出されます。
- **順序入れ替え：** Superを押しながら左クリックのドラッグでウインドウの入れ替えができます。

**画面外のウィンドウ：** どのくらいはみ出たかで対応が変化します。

- **ワークスペースの端からはみ出る**（つまりその先には他のモニターがない）：ウィンドウの過半がモニター内に残る限り、ゴーストにならずクリックできるウィンドウのままはみ出ます。
- **隣接するモニターへはみ出る**：Muffinが隣接モニターに分割するのを避けるため、スクリーンショットでつくった架空のウィンドウであるゴーストを置き、実際のウィンドウ本体は最小化されます。モニターごとのスクロールモードを達成するために必要なための措置です。
- **完全に画面外**：ゴーストなしで完全に最小化されます。タイル内での順序は保たれるので再フォーカスで周りのタイルも再構成されます。


## 外部ツールと IPC

`~/.config/omarchy-scrolling-tile@shirono/hooks/` — `command.json`（100 ms ごとに消費）、`status.json`、`tile-order.json`（エンジンのストリップ順序ミラー。順序が変わったときだけ書き換えられ、付帯アプレットが読む）、そして端ストリップが参照するエッジ状態ゲート。アクション：`focus-neighbor`、`focus-neighbor-pointer`、`focus-edge`、`swap-neighbor`、`resize-step`、`toggle-scrolling`、`reveal-edge`、`open-terminal`、`toggle-tiling`、`toggle-gaps`、`retile`、`reset-layout`、`activate-window`、`toggle-float`、`defloat-all`、`show-status`、`notify`、`dump-geometry`、`dump-stats`、`dump-ghosts`、`perf-reset`、`perf-ab`。

オプションの `hyprmon-edge` C ヘルパー（`install.sh` がビルドして自動起動に登録）は、全モニターの左右のちょうど端に、不可視の 2px クリック領域を置きます：クリックするとストリップはその端へ進み、他のモニター上の端クリックは、そこに最も近いウィンドウをアクティベーションします。初期設定のように常にゴーストがあればあまり必要はありません。

## 付属アプレット：strip-window-list

![strip-window-list on the panel: window icons in strip order](OST_applet.png)

アクティブなウィンドウの周りのタイルの状態を順番どおりに表示するアプレットで、ゴーストより遠くにあるウィンドウへの切り替えに便利です。

`panel/` サブディレクトリに strip-window-list アプレットが同梱されています。インストールスクリプト`install.sh` が `~/.local/share/cinnamon/applets/` へと追加しますが、自動ではパネルへ追加されませんので、ユーザーが必要なモニターごとに追加してください（パネル中央が見やすいです）。

- `hooks/tile-order.json`（上記参照）を読み、エンジンが実際に順序を書き換えたときだけ再描画します。
- **スコープ：** フォーカス中のウィンドウの ±3 個のみ表示（最大 7 アイコン）なので、タイルが何個あってもウィジェットは固定長となります。フォーカスがないときは、タイルの先頭を表示します。モニターにタイルがない時は、アプレット自体が非表示になります。
- **フォーカス中**のアイコンはハイライト。画面外に最小化したウィンドウは、その位置のまま暗く表示されます。
- **左クリック**でアクティベート：最小化されているなら復元し、画面内に収まる位置まで遷移します（`activate-window`）。
- **中クリック**でウィンドウを最小化します（ストリップから消え、あらためて復元するまで表示されません）。最小化ウィンドウを中クリックすると復元します。

## 設定

設定ダイアログ（Cinnamon → 設定 → 拡張機能 → 設定）：

![omarchy-scrolling-tile 設定](OST_extension_settings.png)

初期設定では２つのウインドウが同時に表示されます。Steamはタイルマネージャーの例外に設定。ウインドウ周りのスペーサーのピクセル数やウィンドウ間のピクセル数、そしてゴーストの幅も設定可能です。

各設定の詳細はツールチップを参照。

## 開発

本エクステンションは og-yona による `hyprmon` のフォークです。依存するモデルモジュールは `hyprmon/` フォルダにまとまっています — [hyprmon](https://github.com/og-yona/hyprmon) からそのまま使っているのは `tiling-state-io.js` と `forced-float-rules.js`、そしてここで魔改造したのが `scrolling-layout.js`、`window-utils.js`、`window-grabs.js`（最小化ウィンドウのゲート、Superキーでのマウスドラッグ検出）。`node scroll-overflow.test.js` でモデルのユニットテストが走ります。

## 翻訳

設定ダイアログは uuid ドメインの gettext で翻訳されます：`po/` にテンプレート（`cinnamon-xlet-makepot .` で再生成）と翻訳が入り、日本語は `po/ja.po` として同梱。`install.sh` が `~/.local/share/locale/` へコンパイルします。ダイアログの言語はセッションのロケールに従います。

## ライセンスと帰属

GPL-3.0 — [LICENSE](LICENSE) を参照。og-yona の [hyprmon](https://github.com/og-yona/hyprmon) がベースで、スクロールエンジン、ホットキーフロントエンド、`hyprmon-edge` ヘルパー（独自実装。名前は hyprmon スタイルのフックプロトコルを読むことに由来）は shirono による派生作品（2026）です。
