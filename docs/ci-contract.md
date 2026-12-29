# CI契約

Latticeの工場CIが検証する実行環境は、macOS native、Linux native、Windows nativeである。
WSL2の工場環境はオーナー確認により廃止済みで、CIの対象外とする。Linuxの旧label `linux-native`も
退役済みで、Linuxのフル試験は工場契約（dotagents `lib/factory/deployment-contract.mjs`）の
full CI席`linux-workstation`へ割り当てる。`factory-linux-main`（`linux-server`）は運用workflow専用で、通常CIを受けない。
CIは受付（`classify`）で `testgate check-mac-scope` による `.testgate-mac.json` とworkflow配線の検査を先に行い、通った変更だけを各OSへ流す。`linux` と `windows` は `classify` 後に独立して走り、共有MacBook Air上の `macos` は `linux` 成功後に `.testgate-mac.json` のmacOS固有試験だけを実行する（`workflow_dispatch` の `macos_full: true` で全試験を上書き実行できる）。最終合否は `gate` が集約し、`main` のブランチ保護は `ownership`・`full / classify`・`full / gate` を必須とする。

| job | 証明すること | 実行内容 |
| --- | --- | --- |
| `full / classify` | 変更種別とmacOS試験範囲の妥当性 | `ubuntu-latest`で差分判定・`testgate check-mac-scope`・main coverage判定 |
| `full / linux` | Linuxで全製品契約が成立すること | `factory-linux-rabbit`で全試験（PR時は差分範囲） |
| `full / windows` | Windowsで全製品契約が成立すること | `factory-windows-fox`で全試験（PR時は差分範囲・Linux非依存） |
| `full / macos` | macOS固有の挙動が成立すること | `linux`成功後に`factory-macos-m5`で`.testgate-mac.json`のmacOS固有試験（`macos_full=true`で全試験） |
| `full / gate` | 予定した全環境が成功したこと | `ubuntu-latest`で`classify`・`linux`・`windows`・`macos`の結果を集約 |

`linux` と `windows` は現行製品suite・sensor・静的check・ToDo store検証を実行し、`macos` は `.testgate-mac.json` を唯一の正本としてmacOS固有suiteのみ実行する。
`npm run test:profile -- --profile=<name>`のOS別profileは、実装中のfocused確認用として維持する。
通常の新規suiteは自動的に`core`へ入り、`linux`・`windows`のCI対象になる（darwin固有の挙動を検証するsuiteは `.testgate-mac.json` へ追加する）。

The three OS jobs use the organization self-hosted runners (`windows` independent of `linux`, `macos` gated on `classify` + `linux`). The caller triggers on main pushes, pull requests targeting main, and explicit workflow dispatch. A new push to a pull request cancels that PR's superseded run (`concurrency`, grouped by PR ref, `cancel-in-progress` only for `pull_request`), so the single runner per environment is not spent on heads that can no longer be accepted. Main pushes and dispatches are grouped by their own run id and are never cancelled or replaced, so main keeps per-commit evidence. Job timeouts stay near twice the normal duration so a hang does not stay `in_progress`. Cancellation is not a consumer-lifetime guarantee.

## 各jobのNode

| job | Nodeの出どころ | Latticeが持つもの | Latticeが持たないもの |
| --- | --- | --- | --- |
| `full / macos` | 工場のhost copy `/usr/local/libexec/dotagents/factory-node-runtime.sh <version> <sha256>`（契約: dotagents `docs/feature-map/mac-node-runtime.md`）。step `macos_runtime`が受領JSONをlogへ出し、`directory=`/`node=`を`GITHUB_OUTPUT`へ書く | 版とSHA-256（`publish.yml`の`node-version`と同じ版）、`steps.macos_runtime.outputs.directory`の`bin`をPATHの先頭に置くこと | 置き場の選択（`/Users/Shared/factory-node/...`）、世代の作成・退役、ESETの許可。baseは渡さず、runner homeへは入れない |
| `full / linux` | `scripts/ci-linux-node-runtime.sh`がjob専有の一時folderへ公式archiveを入れる | 取得・SHA照合・展開 | — |
| `full / windows` | `scripts/ci-windows-node-runtime.ps1`がjob専有の一時folderへ入れる | 取得・SHA照合・展開 | — |

macOSで工場のスクリプトが失敗すると、そのjobだけが失敗する。次の通常jobは工場の状態から選び直す。

## 公開（publish.yml）

公開jobは検査を再実行しない。`publish.yml`は`main`上の明示的な`workflow_dispatch`専用であり、
通常の`main` pushでは自動起動しない（多段監査中の版上げで未確定版がnpmへ出ないようにするため）。
`main`先頭に成功した`CI`のpush runがあることをAPIで確認したうえで、そのcommitの木をそのままOIDCで
npm公開し（registryに未公開で`latest`より新しい版だけ）、続けて`CHANGELOG.md`の該当節からタグ
`v<version>`とGitHub Releaseを作成する（`npm_publish`と`github_release`を分けて判定するため、
部分失敗後の再実行でも冪等に不足分だけ補える）。`main`のCIは「PRの試験済みmerge木と同一」（絞った試験でも全部の試験でも、3つのOSが緑ならよい）の省略（`scripts/ci-main-coverage.mjs`）で
成功してよく、木の同一性は満たされる。流れと状態遷移は
[release publication flow](architecture/dfd-release-publish.md)が正本である。

## Documentation verification

The release coordinator owns the [documentation module](architecture/modules/documentation/module.json).
CI classification sends documentation changes to `npm run check:docs`.
The verifier reads release metadata, the live document index and Markdown links.
Missing local targets, unindexed top-level documents or inconsistent versions fail the check.
The packed Markdown check verifies references in the distribution. Both checks are read-only.
Retired documents are available through Git history. Historical paths in immutable records refer to the recorded revision.
