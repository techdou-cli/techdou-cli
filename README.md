# TechDou CLI

TechDou 开源 Agent Skill 的管理与维护工具。发现、安装和更新 [techdou-cli](https://github.com/techdou-cli) 的公开技能，记录安装来源与版本，检查本地修改，并安全卸载。

- 默认安装到共享技能目录 `~/.agents/skills`。
- 内置 42 个技能仓库，支持仓库短名、技能名称和 GitHub URL。
- 支持 Codex、Claude Code、Cursor、WorkBuddy、OpenCode 的目标目录及自定义路径。
- Node.js 22+，无第三方运行依赖。技能下载本身无需 Git。
- 提供 JSON 输出，便于 AI Agent 和脚本调用。

CLI 的 npm 包包含安装器和技能清单；技能内容从各自公开 GitHub 仓库下载。目录位置支持不代表各 Agent 必然自动加载，请按对应 Agent 的技能发现规则刷新或重启。

## 安装与快速开始

当前版本为 **0.2.0**，尚未发布到 npm。现在可以直接从 GitHub 运行，需要本机安装 Node.js 22+ 和 Git：

```sh
npx --yes github:techdou-cli/techdou-cli help
npx --yes github:techdou-cli/techdou-cli list
npx --yes github:techdou-cli/techdou-cli info edu-image-prompt
npx --yes github:techdou-cli/techdou-cli install edu-image-prompt
```

也可以全局安装 CLI，随后直接使用 `techdou`：

```sh
npm install --global github:techdou-cli/techdou-cli
techdou --version
techdou list
techdou install edu-image-prompt
```

全局安装的是 CLI 程序；技能在运行 `install` 时写入目标技能目录。已有同名技能若不是 TechDou 管理的安装，会拒绝覆盖。可使用专用目录试用：

```sh
techdou install edu-image-prompt --to ./test-skills
```

未来发布 npm 包后，才能使用 `npx techdou ...` 或 `npm install --global techdou`。GitHub 安装当前跟随仓库默认分支；需要固定安装器版本时，可在 GitHub 包地址后追加 `#提交SHA`。

## 命令

| 命令 | 用途 |
|---|---|
| `techdou list [关键词]` | 列出技能，离线可用 |
| `techdou search <关键词>` | 搜索技能 |
| `techdou info <来源>` | 查看仓库、技能路径及依赖提示 |
| `techdou install <来源>` | 下载并安装技能 |
| `techdou status [技能名]` | 查看受管安装和本地修改 |
| `techdou update [技能名] --check` | 检查可用更新，不修改安装 |
| `techdou update [技能名]` | 更新本工具管理的安装 |
| `techdou remove <技能名> --yes` | 卸载本工具管理的安装 |
| `techdou catalog refresh` | 同步技能目录，发现符合规则的新技能 |
| `techdou doctor` | 检查 Node.js、目标路径及事务残留 |
| `techdou help` / `techdou --version` | 查看帮助 / 版本 |

```sh
techdou search 语音
techdou install agnes-ai-generation
techdou install techdou-cli/paper-reading
techdou update --check
techdou update paper-reading
techdou remove paper-reading --yes
```

`skills install`、`skills status` 等是对应顶层命令的别名。`install` 是本 CLI 定义的子命令。

### JSON 与退出码

所有命令支持 `--json`。成功返回 `ok: true`；失败返回 `ok: false`、`error`、`message`。参数错误退出码为 `2`，其他失败为 `1`，成功为 `0`。

```sh
techdou list --json
techdou info edu-image-prompt --json
techdou update --check --json
```

目录刷新结果中的 `partial: true` 表示部分仓库仍未完成扫描；此时 `ok: true` 只表示本次结果已保存，应处理提示或稍后再次刷新。

## 技能目录与自动收录

内置 [42 个核对过的技能仓库](catalog/projects.json)。安装文件夹名称取 `SKILL.md` 的 `name`，例如 `agnes-ai-generation-skill` 仓库安装为 `agnes-ai-generation`。

后续自动加入技能列表的新仓库必须同时满足：

1. 属于 GitHub techdou-cli 组织或 techdou 个人账号，且公开。
2. GitHub 元数据的 `fork` 为 `false`。
3. 仓库 Topics 包含 `agent-skill`。
4. 根目录或子目录存在通过格式、大小与路径检查的 `SKILL.md`。

首版指定清单直接纳入，不要求重新添加 topic。新增技能在 GitHub 仓库首页 About 设置中添加 `agent-skill` 后，使用者运行：

```sh
techdou catalog refresh
techdou list
techdou info 新技能名
techdou install 新技能名
```

刷新会验证新增或有变化的仓库，复用已完成且默认分支与 `pushed_at` 均未变化的扫描。已确认的技能改名和入口删除会同步到目录。网络故障、仓库不可见或限流时保留已知入口，并报告失败或待扫描项；再次刷新继续。

刷新不会后台监听 GitHub push，也不会自动安装或更新本地技能。尚未收录的受支持账号公开技能可以通过完整仓库 URL 显式安装，但不会因此自动进入默认清单。已迁移的技能会按 GitHub 仓库 ID 校验来源，旧安装仍可更新。

目前的“维护”包括目录同步和本地安装维护，不修改、提交或发布上游技能仓库。

## 安装目标与版本选择

安装、状态、更新、卸载和诊断均支持 `--to`，每次只操作一个目标目录：

| 参数 | 目录 |
|---|---|
| 默认 / `--to agents` | `~/.agents/skills` |
| `--to codex` | `$CODEX_HOME/skills`，未设置时 `~/.codex/skills` |
| `--to claude` | `~/.claude/skills` |
| `--to cursor` | `~/.cursor/skills` |
| `--to workbuddy` | `~/.workbuddy/skills` |
| `--to opencode` | `$XDG_CONFIG_HOME/opencode/skills`，未设置时 `~/.config/opencode/skills` |
| `--to 路径` | 指定的专用技能目录，支持 `~/` |

Windows 路径含空格时使用双引号：

```powershell
techdou install edu-image-prompt --to "$env:USERPROFILE\.agents\skills"
techdou status --to "D:\Agent Skills"
```

安装来源可用技能名、`techdou-cli/仓库名`、HTTPS GitHub 仓库 URL 或 tree 子目录 URL。多技能仓库需明确选择 `--skill` 或 `--all`；同名入口可用 `--path` 精确选择。

```sh
techdou install techdou-cli/edu-image-prompt --ref main
techdou install https://github.com/techdou-cli/edu-image-prompt/tree/main
techdou install techdou-cli/example-skills --skill example --path skills/example
techdou install techdou-cli/example-skills --all
techdou update edu-image-prompt --ref main
```

`example-skills` 是说明参数的示例仓库名，请替换为实际技能合集。分支名包含 `/` 时使用仓库首页 URL 配合 `--ref` 和 `--path`。

工具先将分支或标签解析到固定 commit，再下载该提交的源码包。`update` 跟踪保存的分支；`update --ref` 可以切换跟踪来源，固定提交则持续锁定该提交。

## 文件与安装保护

- 保留 `SKILL.md`、`scripts/`、`references/`、`templates/`、`examples/`、`tests/`、`assets/` 及许可文件。
- 过滤凭据文件、IDE 配置、虚拟环境、缓存、根构建产物和内部规划。被技能入口或运行说明引用的 `docs/`、运行目录内必要样例和模板会保留。
- 不执行技能脚本、不安装技能运行依赖、不配置账号或密钥。Git LFS 大文件可能保留为指针，需要按上游说明另外准备。
- `.techdou-state.json` 保存仓库、分支、commit、子目录和文件 SHA-256，只管理自身记录中的安装。
- 更新或卸载前检查本地文件；修改、缺失、新增文件或异常链接会阻止操作。同名但非受管目录不会被覆盖。
- 使用锁和分阶段替换；状态保存失败时回滚本次目录替换。强行终止或断电不保证自动恢复，`doctor` 会报告残留供核实。
- 拒绝路径越界、符号链接、设备文件、重复文件、大小写冲突及 Windows 保留名称。不能以磁盘根目录或用户目录本身为技能根目录。
- 压缩下载上限 64 MiB、解压上限 256 MiB、归档条目上限 15,000；发现扫描每仓库最多 100 个入口、每入口最多 1 MiB。

入口验证支持顶层 `name`、非空标量或块格式 `description` 和可选版本元数据；名称限 64 字符的小写字母、数字与连字符。本工具不实现完整 YAML 解析。

技能结构可安装不代表业务流程已验证。Python、ffmpeg、GPU、模型、浏览器插件和外部 API 权限等，请按各技能上游 README 准备。

## 网络、凭据与缓存

公开技能默认无需登录。GitHub API 限流时，可在当前进程环境中提供 `GH_TOKEN` 或 `GITHUB_TOKEN`。令牌仅发送到 `api.github.com`，不发送到源码下载域名，也不写入安装记录。

不要把真实令牌写入命令参数、README、源码、远端 URL 或 Git 历史。`.env`、`.npmrc`、私钥、证书、开发软件配置、缓存与内部文档已列入 `.gitignore`。`.gitignore` 无法自动清除已提交的秘密，提交前仍需检查实际文件内容。

目录缓存位于 Windows `%APPDATA%/techdou/catalog.json`，其他系统位于 `$XDG_CONFIG_HOME/techdou/catalog.json`（默认 `~/.config/techdou`）。`TECHDOU_HOME` 可覆盖缓存根目录。缓存损坏时可运行 `catalog refresh` 重建。

## 开发

```sh
git clone https://github.com/techdou-cli/techdou-cli.git
cd techdou-cli
npm ci --ignore-scripts
node bin/techdou.js list
npm run check
npm test
npm run check:pack
```

```text
.github/workflows/   持续集成和 npm 发布流程
bin/                CLI 入口
catalog/            技能清单
src/                参数、GitHub、发现、归档与安装管理逻辑
scripts/            语法、打包和发布检查
test/               自动测试与测试数据
README.md           公开使用说明
LICENSE             CLI 许可
```

内部需求、设计、计划、审查报告和开发状态保存在仓库之外，不纳入版本控制。技能必需的 `references/`、`scripts/`、`templates/`、`examples/` 和 `tests/` 不应被当作内部文档排除。

`package.json` 的 `files` 白名单限制 npm 包内容为 `bin/`、`src/`、`catalog/`、README、LICENSE 及 npm 自动包含的包元数据。测试、维护脚本、工作流和本地报告不进入运行包。

## 发布

GitHub Actions 的 `ci.yml` 在 push、pull request 和手动触发时，使用 Windows、macOS、Linux 的 Node.js 22 / 24 执行检查、测试及打包后验证。

npm 首次发布需要包维护者自己的账号、名称可用性核查及 npm 授权。仓库公开不等于 npm 包已经发布：

```sh
npm view techdou name --registry https://registry.npmjs.org
npm login
npm publish --access public
```

查询为 E404 才表示查询时未找到，名称不会因此预留。首次发布后，配置 [npm Trusted Publisher](https://docs.npmjs.com/trusted-publishers/)：GitHub owner `techdou`、仓库 `techdou-cli`、工作流 `publish.yml`。

`publish.yml` 由正式 GitHub Release 触发，先完成三系统检查，再通过 OpenID Connect（OIDC）临时身份发布 npm。它不要求长期 npm 写入令牌；预发布 Release 不执行 npm 发布。Release tag 必须等于 `v` 加当前包版本，例如 `v0.2.0`；每个 npm 版本只能发布一次，后续发布应递增版本。

当前没有发布 npm Release。自动发布前必须完成 npm 账号与 Trusted Publisher 配置。首次手动发布说明见 [npm 官方文档](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages/)。

## 许可

本 CLI 使用 [MIT](LICENSE) 许可。技能保留各自上游许可；公开可访问不自动授予未声明的再分发权限。本仓库不内嵌技能正文，也不提供付费授权或私有技能交付服务。
