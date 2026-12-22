# omarchy-scrolling-tile

[English](README.md) | **日本語**

![スクロールストリップの動作例：フォーカス中のウィンドウがエリアを占有し、画面外のウィンドウがアクティベーション用の細片として左端から覗き、もう一方のモニターは干渉されていない](OST_demo.png)

X11/cinnamon 上で動く、Niri/hyprland みたいな横スクロールレイアウトを追加するエクステンションです。

Omarchy のスクロールモード（Super+L）に慣れたあと、Linux Mint のマシンのお世話をするのもこれでストレスが軽減。各モニターごとにスクロールタイルを持てます（このフォークでは dwindle は未対応）。

## ざっくり

- Super + L でスクロールタイルモードをオン（再度押すとオフ）。
- Niri/hyprland と同様に、ウィンドウを生み出し続ける（ターミナルは Super + EnterでOmarchyみたいにも出せる）。最初のウィンドウは全画面を占有し、次のウィンドウで 50%:50% に分割され、その先は右へスクロールしていきます。一画面に表示するウィンドウの数は設定から変更可能。
- 全体が見えているウィンドウへの遷移では視点は移動しません。画面からはみ出たウィンドウは、近い端にスナップします。
- 隣のモニターにはみ出るウィンドウは、画面端でゴースト（スクリーンショットｗｗ）になります。ワークスペースの端（モニター間の境界ではない）にかかったウィンドウは、ゴーストではなく実際のウィンドウのままはみ出ます。
- タイトルバーのドラッグはその位置を記憶しするメモリーモードがあります。初期値OFF。メモリーモードではそのウィンドウにフォーカスが戻ると、同じようにウィンドウが配置されます。
- 画面端をクリックすると、その端のウィンドウへ遷移します（オプションでON/OFF可）。

## インストール

`./install.sh` — `~/.local/share/cinnamon/extensions/` へインストールします。

インストーラーの起動オプション
- `--symlink` — 開発モード：コピーではなくリポジトリをシンボリックリンク
- `--no-hotkeys` — `enableHotkeys` をオフ（キーレスエンジン）
- `--no-edge` — オプションの画面端クリックヘルパーをスキップ
- `--remove` — アンインストール

インストーラーは、gcc と X11 ヘッダーがあればオプションの `hyprmon-edge` ヘルパー（画面端をクリック遷移用）をビルドし、`msgfmt` があれば `po/*.po` の翻訳をコンパイルします。

これらの依存症パッケージは 

`sudo apt install gcc libx11-dev libxrandr-dev libxi-dev gettext` 

でインストールできます。なくても英語設定メニューになり、画面端をクリック遷移が使えないだけです。

手動でのインストール：このレポジトリーフォルダを `~/.local/share/cinnamon/extensions/omarchy-scrolling-tile@shirono` としてシンボリックリンクし、拡張機能の設定で有効にしてください。

CLIツール：

`./tile-hookctl.sh status`
`./tile-hookctl.sh send <action> key=value`


## ショートカットと操作

ショートカットキーは既定はオンですが、設定から解除（`enableHotkeys`）で解除可能。また、キー割り当てはエクステンションの設定ダイアログで変更できます。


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
| エンジンの状態を表示（通知） | `Shift+Super+S` |

**Cinnamon 6 はすでに Super+Left/Right を**独自のウィンドウタイル（`push-tile-left/right`）に割り当てています。Cinnamon の `push-tile-left/right` を空にするか、エンジンのキーに変更して競合を解消する必要があります。

もしくは補助プロジェクト [mac-keys](https://github.com/shironoY6/mac-keys) を入れると勝手に解消します。mac-keys はLinuxでもcmdキーでコピペや全選択などできるようにするエクステンションで、このエクステンションのショートカットも追加します。

## ウィンドウの遷移の挙動、Omarchyとの違い

- Omarchyを完全に再現するのは無理だったので、私好みの魔改造になっています。
- **フォーカスルール：** 完全に映っているフォーカス中のウィンドウには何も動きません。Omarchyではすでに遷移が始まります。橋が切れているウィンドウは、クリックでモニター端にスナップし、その他のウィンドウがその周囲に隙間なく並びます。クリックしやすいように次のウィンドウがある場合はその切れ端がちょいと見えるように配置されます。
- **Reveal-edge（`Super+Ctrl+R`）：** 画面外のウィンドウの端の帯をちょうど出す最小量だけ、見えているウィンドウを縮小します。拡大はしません。レイアウトがおかしくなったときに使うと修復できます。
- **リサイズは変化の方向へと他のウィンドウを押す：** Superを押しながら右クリックのドラッグでウィンドウのリサイズが可能で、他のウインドウは押し出されます。
- **順序入れ替え：** Superを押しながら左クリックのドラッグでウインドウの入れ替えができます。

**ドラッグの記憶。** メモリーモードがONの場合、タイトルバーをドラッグすると、その位置を記憶します（はみ出ない位置に補正される）。記憶は視点遷移のヒントであってレイアウトに失敗すると無視されます。

**画面外のウィンドウ。** はみ出たウインドウはどのくらいはみ出たかで対応が変化します。

- **ワークスペースの端からはみ出る**（つまりその先には他のモニターがない）：ウィンドウの過半がモニター内に残る限り、ゴーストにならず、クリックできる生のウィンドウのままはみ出ます。
- **隣接するモニターへはみ出る**：Muffinが気を利かせてしまうため、スクリーンショットでつくった架空のウィンドウであるゴーストを置き、本体は最小化されます。
- **完全に画面外**：ゴーストなしで最小化されます。タイル内での順序は保たれるので再フォーカスで再構成されます。


## 外部ツールと IPC

`~/.config/omarchy-scrolling-tile@shirono/hooks/` — `command.json`（100 ms ごとに消費）、`status.json`、そして端ストリップが参照するエッジ状態ゲート。アクション：`focus-neighbor`、`focus-neighbor-pointer`、`focus-edge`、`swap-neighbor`、`resize-step`、`toggle-scrolling`、`reveal-edge`、`open-terminal`、`toggle-tiling`、`toggle-gaps`、`retile`、`reset-layout`、`toggle-float`、`defloat-all`、`pin-focused`、`show-status`、`notify`、`dump-geometry`、`dump-stats`、`dump-ghosts`、`perf-reset`、`perf-ab`。

オプションの `hyprmon-edge` C ヘルパー（`install.sh` がビルドして自動起動に登録）は、全モニターの左右のちょうど端に、不可視の 2px クリック領域を置きます：クリックするとストリップはその端へ進み、他のモニター上の端クリックは、そこに最も近いウィンドウをアクティベーションします。

## 設定

設定ダイアログ（Cinnamon → 設定 → 拡張機能 → 設定）：

![omarchy-scrolling-tile 設定](OST_extension_settings.png)

デフォルト既定：新規ワークスペース / モニターでタイル配置・スクロールオン、表示列数 2、Reveal-edge 縮小上限 90 px、アクティベーション細片 72 px、ゴーストマーカー 18 px、外側ギャップなし、内側ギャップ 18 px、リサイズステップ 8 px、最小タイル 120 px、ターミナルは `gnome-terminal`、強制フロート規則は空、画面外ウィンドウの最小化 + ゴーストオン、デバッグ再タイルログオフ。既定のウィンドウ幅はゴーストレーンの分を予約するため、ゴーストは隣接ウィンドウとの完全な 18 px のギャップで収まります。エンジンが記録した幅は配置を固定せず、残余を再配分します。ユーザーが設定した幅は縮小されず、その幅で余裕がない場合はゴーストは消えます。モニター単位のスクロールとワークスペース単位のタイル / ギャップ切替は `tiling-state.json` に保存されます。

## 開発

hyprmon 由来のモデルモジュールは `hyprmon/` フォルダにまとまっています — [hyprmon](https://github.com/og-yona/hyprmon) からそのまま使っているのが `tiling-state-io.js` と `forced-float-rules.js`、そしてここで魔改造したのが `scrolling-layout.js`、`window-utils.js`、`window-grabs.js`（再配置プランナー、最小化ウィンドウのゲート、Super ドラッグ検出）。`node scroll-overflow.test.js` でモデルのユニットテストが走ります。

## 翻訳

設定ダイアログは uuid ドメインの gettext で翻訳されます：`po/` にテンプレート（`cinnamon-xlet-makepot .` で再生成）と翻訳が入り、日本語は `po/ja.po` として同梱。`install.sh` が `~/.local/share/locale/` へコンパイルします。ダイアログの言語はセッションのロケールに従います。

## ライセンスと帰属

GPL-3.0 — [LICENSE](LICENSE) を参照。og-yona の [hyprmon](https://github.com/og-yona/hyprmon) がベースで、スクロールエンジン、ホットキーフロントエンド、`hyprmon-edge` ヘルパー（独自実装。名前は hyprmon スタイルのフックプロトコルを読むことに由来）は shirono による派生作品（2026）です。
