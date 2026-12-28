# DSH STORE 接入

OpenWrite 是一个完整的小说创作插件套件。商城安装目标是仓库根包 `dsh-openwrite`，不是其中的开发子包。

## 唯一安装目标

在商城申请中填写：

- GitHub repository：`https://github.com/LiPu-jpg/Openwrite`
- Plugin path (optional)：`.`（显式填写，不能留空让扫描器猜测）
- manifestPath：`package.json`
- Bundle Patch：`cordis.patch.yml`

根包统一加载 `openwrite-bundle`、`openwrite-bridge`、`studio-panel`。这些既有 ID 保持稳定。`packages/openwrite-bridge`、`packages/studio-panel` 是内部开发包，不应和根包一起登记到同一个 Profile，也不需要删除它们或拆成独立商城条目。

源码验收必须固定到完整 Commit；`prepare` 会自包含构建三个内部插件，包含 Core wheel、编辑器静态资源、预设和许可证，不依赖相邻源码。构建授权仍遵循用户的 pnpm 设置。普通用户优先使用 npm 预编译包：`dsh plugin --profile web add -w dsh-openwrite@latest`。latest 只在执行安装或升级时解析，运行中不自动更新。市场的版本、兼容和验收字段应记录实际核验的精确版本；不能把已有验收结果自动套用到未来版本。精确 npm 版本及对应 GitHub Release `.tgz` 继续用于复现与回退，见 README。

## 0.2.26

### #142：商城仍选择 0.2.25

报告的实际命令是不带版本的 `dsh plugin --profile desktop add dsh-openwrite`，
被拒版本为 0.2.25。此版本确实没有声明 DSH 0.2.1-rc.3；0.2.26 起已加入，
已发布的 0.2.28 根包与所有内嵌子包继续覆盖该精确宿主。
安装入口应显式指定已经验收的版本或 `dsh-openwrite@latest`，避免旧的精确依赖选择被沿用。
最新 npm 元数据、profile 的 spec/锁和实际安装版本应分别核对，不能只修改商城展示字段。
当前不能仅凭日志认定报告者的具体缓存来源；排查和停机升级步骤见
[Stale package selection](INSTALL.md#stale-package-selection)。

0.2.26 在根包及全部内嵌子包加入精确 `0.2.1-rc.3` 声明，真实 Web 客户端验收通过。
市场请按实际 npm/Release 制品及其验收报告记录版本和兼容信息。
验证范围见 [#105–#113 修复说明](ISSUES_105_113.md)。

## 兼容声明与证据

根 `package.json` 的 `dsh.compatibility.dshReleases` 是精确版本声明；没有实际验证的版本保持 `unknown`。Node.js 下限是 22.19.0，完整基础平台矩阵使用 Node 24，Node 22.19/26 作兼容检查；系统与架构限制见安装指南。

本机 macOS arm64 / Node 24.15 使用 0.2.7 运行代码对 alpha.1 完成了隔离安装、启动、后端初始化、恢复、回退与卸载验证；新版元数据及正式产物另由下述 CI 门禁验证。

alpha 浏览器验收进一步发现 persona 配置由 `text` 改成了必填 `prefix`；预设使用 YAML 锚点将同一份身份文本提供给两个字段，并以两版实际 Config / apply 验证身份只注册一次。

构建基线仍是 `0.1.2-rc.1`。兼容声明覆盖精确版本 `0.1.2-rc.1`、`0.1.5-alpha.1`、`0.1.7-rc.2`、`0.2.0-rc.2`、`0.2.1-rc.2`、`0.2.1-rc.3`、`0.2.1-rc.4`、`0.2.1-rc.5`、`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5`、`0.4.0-alpha.1`、`0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1`，并分别保留已完成的 Web 客户端验收；`0.1.3-alpha.1`、`0.1.3-alpha.2` 保持未知。这不自动升级用户宿主，也不承诺未验证的新版本自动兼容。`0.2.23` 已发布到 npm `latest` 与 GitHub Release，完整平台矩阵、源码安装和四份宿主客户端报告见[发布验收](RELEASE_ACCEPTANCE.md#023)；本机另复验了 `0.2.1-rc.2` 的安装闸门、客户端激活、预设选择、工作台入口与三页签及其他插件共存。内置 DoG 引擎已移除（见 README），需要图形化 DoG 验证可自行安装 `@fuxi-ailabs/dsh-dog@alpha`。

`0.4.0-alpha.2`、`0.4.0-alpha.3` 与 `0.4.0-rc.1` 于 0.2.44 加入声明：同步将 `@deepseek-ai/cordis` peer 扩至 `~4.3.0`（适配 `0.4.0-rc.1` 随包的 `cordis@4.3.0` 与 `schemastery@3.21.0`），并在真实 `0.4.0-alpha.2`、`0.4.0-alpha.3`、`0.4.0-rc.1` 宿主上完成安装干跑、预设 schema 校验、56 个 `novel_*` 工具契约校验、Chromium 客户端引导及真实 Core 端到端验收；同时在 `0.4.0-rc.1` 上验证了 `@ebony-vinyl/dsh-our-free-model@3.2.8` 联动可用性。

`0.3.0-rc.1`–`0.3.0-rc.5` 与 `0.4.0-alpha.1` 于 0.2.43 加入声明（修 [#191](https://github.com/LiPu-jpg/Openwrite/issues/191)、[#193](https://github.com/LiPu-jpg/Openwrite/issues/193)、[#194](https://github.com/LiPu-jpg/Openwrite/issues/194)、[#195](https://github.com/LiPu-jpg/Openwrite/issues/195)、[#196](https://github.com/LiPu-jpg/Openwrite/issues/196)）：同步将 `@deepseek-ai/schemastery` 从运行时 `dependencies` 移至 `peerDependencies` 消除宿主遮蔽，将 `@deepseek-ai/cordis` peer 扩至 4.2 系、将 `studio-panel` React peer 扩至 React 19，统一采用 `auth: 'required'` + `peer` / `connection.admit` 鉴权修复设置页 HTTP 400，并在 `0.4.0-alpha.1` 适配 `environments.mainDirectory` 与无 workflow/ralph 预设裁剪。已在真实 `0.3.0-rc.4`、`0.3.0-rc.5`、`0.4.0-alpha.1` 及 `0.1.2-rc.1` 完成安装干跑、预设校验与 Chromium 客户端引导验收。

`0.2.2-rc.4` 与 `0.2.2-rc.5` 于 0.2.42 加入声明：此前 `dsh plugin add dsh-openwrite` 在这两个宿主上同样被版本闸门直接拒绝（[#175](https://github.com/LiPu-jpg/Openwrite/issues/175)、[#176](https://github.com/LiPu-jpg/Openwrite/issues/176)–[#185](https://github.com/LiPu-jpg/Openwrite/issues/185)）。两个宿主各用官方 registry 的精确包完成安装闸门、客户端激活、预设选择与工作台入口验证（release-validation 矩阵新增两条腿，按上游发布时间设 `--before` 截断，最终验收门禁同步覆盖）。0.2.41 的子路径 `dsh-openwrite/panel` 同时改为 bundled 的真实包根 `@dsh-novel/studio-panel`，避免宿主客户端扫描器漏掉工作台；包内只保留一份面板运行文件，不扩大既有扫描面。已发布版本（含 `0.2.41`）不追溯补声明，需要这两个宿主的用户请升级到 `0.2.42` 或更高版本。

`0.2.2-rc.2` 与 `0.2.2-rc.3` 于 0.2.39 加入声明：此前 `dsh plugin add dsh-openwrite` 在这两个宿主上同样被版本闸门直接拒绝（[#170](https://github.com/LiPu-jpg/Openwrite/issues/170)）。两个宿主各用官方 registry 的精确包完成安装闸门、客户端激活、预设选择与工作台入口验证。已发布版本（含 `0.2.38`）不追溯补声明，需要这两个宿主的用户请升级到 `0.2.39` 或更高版本。

`0.1.7-rc.2` 与 `0.2.2-rc.1` 于 0.2.36 加入声明：此前 `dsh plugin add dsh-openwrite` 在这两个宿主上同样被版本闸门直接拒绝（[#160](https://github.com/LiPu-jpg/Openwrite/issues/160)/[#161](https://github.com/LiPu-jpg/Openwrite/issues/161)/[#163](https://github.com/LiPu-jpg/Openwrite/issues/163)）。两个宿主各用官方 registry 的精确包完成安装闸门、客户端激活、预设选择与工作台入口验证，方法与边界见 [#160/#161/#163 修复说明](ISSUES_160_161_163.md)。已发布版本（含 `0.2.35`）不追溯补声明，需要这两个宿主的用户应等 `0.2.36` 正式发布。

`0.2.1-rc.4` 与 `0.2.1-rc.5` 于 0.2.29 候选加入声明：此前 `dsh plugin add dsh-openwrite` 在这两个宿主上直接被版本闸门拒绝（[#150](https://github.com/LiPu-jpg/Openwrite/issues/150)/[#151](https://github.com/LiPu-jpg/Openwrite/issues/151)/[#142](https://github.com/LiPu-jpg/Openwrite/issues/142)）。两个宿主各用官方 registry 的精确包完成安装闸门、客户端激活、预设选择、工作台三页签及其他插件共存验证，方法与边界见 [#149/#150/#151 修复说明](ISSUES_149_150_151.md)。已发布版本（含 `0.2.28`）不追溯补声明，需要这两个宿主的用户应等 `0.2.29` 正式发布。

2026-09-09，从官方 npm Registry 直接安装 `@deepseek-ai/dsh@0.1.5-alpha.1` 时，上游范围依赖选中了正在发布的 alpha.2，其中 `@deepseek-ai/dsh-tool-pwsh-persistent@^0.1.5-alpha.2` 当时缺失，安装失败（ETARGET）。兼容测试使用 npm 的 `--before=2026-09-09T00:00:00Z` 解析 alpha.1 发布时的依赖，并保留解析锁。没有修改官方包源码或用 replacements/overrides 冒充官方组件。此证据仅适用于报告中的宿主依赖图，不代表后续浮动依赖安装也通过。

可重复执行的隔离验证：

```sh
npm install --prefix .tmp-dsh-alpha @deepseek-ai/dsh@0.1.5-alpha.1 --before=2026-09-09T00:00:00Z --registry=https://registry.npmjs.org
node scripts/release-smoke.mjs dsh-openwrite-<version>.tgz --host-cli=.tmp-dsh-alpha/node_modules/@deepseek-ai/dsh/lib/bin.js
```

不要把 `<version>` 原样复制；使用待验收的真实包路径。脚本创建临时 DSH_HOME、配置和作品注册表，不读取真实凭据、不调用模型。它验证安装、重复安装、其他插件共存、宿主服务版本、后端准备与认证、中文目录初始化、恢复、失败升级与回退、卸载保留数据；最终报告绑定包 SHA-256 和宿主版本。CI 另执行实际浏览器启动、空会话入口与作品创建，不用页面 HTTP 200 代替这些验证。

`Release artifact validation` 增加独立 alpha.1 Linux/Node 24 任务并保留宿主依赖锁。稳定版原生六平台和源码安装门禁仍保留；最终聚合要求 alpha 与稳定版测试同一个产物。未运行的系统/模型测试不能计为通过。以实际工作流报告为准，兼容声明不是安全审计证明。

## 权限与安装影响

- `prepare`：仅源码安装构建插件，声明在 manifest 中；预编译包已有运行资源。
- 文件：读写已绑定作品目录；托管环境、缓存和管理记录位于 `$DSH_HOME/openwrite/`，版本化预设位于 `$DSH_HOME/.agent-presets/`。
- 网络：环境准备从清单中固定来源下载并校验 uv/Python；依赖按锁文件安装。用户发起模型任务时访问其配置的服务。
- 子进程：启动插件管理的 uv/Python 和回环后端，退出/卸载仅清理自己的进程。
- 凭据：模型服务配置由宿主管理；准备环境的子进程使用允许列表环境，不继承无关 API Key。工具策略不是操作系统沙箱。
- 卸载保留作品、凭据和历史；缓存清理是单独操作。旧开发安装按安装指南先备份并迁移，不能同时挂载新旧包。

这些实际能力包括文件写入、网络、子进程和源码构建。不能为了低风险自动收录而隐藏它们、删除核心能力或伪造无权限声明；商城可能需要进一步审核或只提供外部安装入口。目录静态预检、可安装状态、运行验收是不同结果。

## 静态扫描范围

商城扫描器将 DTO 测试中的长英文占位字符串识别为凭据字面量；测试现使用明确的短假值 `test-only` / `test-embedding`，继续验证敏感字段不会进入 DTO。此处没有真实密钥，也没有删除测试。扫描上限仍是 150 个源码文件，仓库文件更多时报告保持“扫描不完整”；子进程和编辑器运行时代码能力继续披露，不能把有界扫描称为完整安全审核。

## 复检

对应 [作者修复请求 #682](https://github.com/AI-Scarlett/DSH-Store/issues/682)。新版固定 Commit 合入默认分支后，用明确的根目录提交预检，并核对商城最新结果。只在其公开结果明确通过后称为“已收录”；提交成功不能冒充审核成功。
