# 研发工作台（DevFlow）

个人研发工作台：聚合 Redmine 工单、GitLab Merge Request、CI 流水线诊断与 AI 评审跟进队列。

![看板](docs/screenshot-board.png)

![卡片上的 MR 徽标](docs/screenshot-mr.png)

![移动端](docs/screenshot-mobile.png)

## 功能特性

- **任务总览**：按版本分组、按状态分列，含优先级、截止日期与完成进度
- **MR 状态关联**：卡片上显示关联的 Merge Request（待合并 / Draft / 已合并 / 冲突 / 未解决讨论），CI 状态可按需查询流水线明细
- **搜索与筛选**：快捷键 `/` 聚焦搜索，支持按类型筛选，折叠偏好本地记忆
- **移动端适配**：响应式布局与触屏优化

## 快速开始

环境要求：[Node.js](https://nodejs.org) ≥ 14。

macOS / Windows / Linux 命令一致：

```bash
git clone https://github.com/OwenShi/redmine-dashboard.git
cd redmine-dashboard
node start.js
```

启动后访问 <http://localhost:7788>，通过本地服务加载看板数据。

`Redmine看板.command`（macOS）与 `start.bat`（Windows）为等价的双击启动方式，可任选。

## 凭据配置（首次使用）

看板通过 API 凭据获取任务数据，以下两种方式任选其一。

### 方式一：redmine CLI（推荐）

安装 redmine CLI 并执行一次 `redmine auth login`。`start.js` 会自动读取其配置，无需其他设置。

### 方式二：环境变量

1. 在 Redmine 网页端获取密钥：**我的帐户 → API 访问密钥 → 显示**
2. 启动时通过环境变量传入：

   ```bash
   REDMINE_URL=https://你的Redmine地址 REDMINE_API_KEY=你的key node start.js
   ```

### MR 状态（可选）

显示 MR 状态需要 GitLab 凭据，以下两种方式任选其一：

**方式一：glab CLI（推荐）**

```bash
# 自建 GitLab 需指定地址；gitlab.com 可省略 --hostname
glab auth login --hostname https://你的GitLab地址
```

后端自动从 glab 的本地配置读取 GitLab 地址与 token，无需其他设置。支持的配置位置：

| 平台 | 配置路径 |
|------|----------|
| macOS | `~/Library/Application Support/glab-cli/config.yml` |
| Linux | `~/.config/glab-cli/config.yml`（遵循 `XDG_CONFIG_HOME`） |
| Windows | `%LOCALAPPDATA%\glab-cli\config.yml` |

也可用 `GLAB_CONFIG_DIR` 环境变量指定自定义位置。

**方式二：环境变量**

同时设置以下两个变量（缺一不可：只有 token 时服务端无法得知 GitLab 地址）：

```bash
GITLAB_URL=https://你的GitLab地址 GITLAB_TOKEN=你的token node start.js
```

token 在 GitLab 网页端创建：**Preferences → Access Tokens**，勾选 `read_api` 权限即可（只读，够用且安全）。

未配置时看板其他功能正常，仅不显示 MR 徽标。凭据仅保存在本机（CLI 配置文件或环境变量），仓库中不含任何密钥。

## 访问控制（登录）

- **浏览器**：首次打开页面输入管理员口令 `WEB_PASSWORD`，服务端校验后下发 `HttpOnly + SameSite=Lax` 签名会话 Cookie（默认 30 天）。换手机或换电脑只需重新输入一次口令，不再把 Runner Token 保存在浏览器 `localStorage`。
- **Runner**：`REVIEW_LOOP_TOKEN` 仅作为机器密钥，只用于 `/api/review-loop/runner/*` 协议接口；浏览器永远拿不到它。
- **所有 `/api/*`**（含看板、工作台、评审跟进）未登录一律返回 401；静态资源仍可加载用于展示登录页。
- 未配置 `WEB_PASSWORD` 时只允许本机（loopback）访问 API，内网访问会被拒绝，避免误部署后裸奔。
- 会话密钥由 `WEB_PASSWORD` 派生（也可用 `WEB_SESSION_SECRET` 单独指定）；修改口令后所有设备会话立即失效。登录接口对同一 IP 15 分钟内失败 10 次后限流。
- 会话 Cookie 走明文 HTTP 仍可能被内网嗅探；如网络不完全可信，请前置内部 HTTPS 反向代理并设置 `WEB_COOKIE_SECURE=1`。
- 退出登录在右上角「关于与状态」菜单中。

## 使用说明

- **交付工作台**采用锁定视口的左右分屏设计（支持 `↑/↓` 与 `j/k` 键盘导航），默认汇总当前指派给自己的进行中工单、近 14 天更新的工单、自己创建的开放 MR 和本机关注事项。支持队列内搜索与排序（紧急度 / 截止日 / 优先级 / 最近更新），自动识别逾期、临期、高优、On Hold 挂起等状态；详情区以 2 列 KV 属性网格展示工单元信息、自动按需加载未解决讨论，并支持在「筛选与视图」面板中保存与删除个人视图。
- **参与 MR**自动补充指派给自己和请自己评审的开放非 Draft MR，可按角色筛选。核对讨论时显示未解决数和近两天最近的其他评论。
- **全局查找**使用 ⌘K 或 Ctrl+K，支持工单编号、MR 编号、项目路径、分支和链接。未命中的精确编号或链接可以按权限向 Redmine / GitLab 查询。同号 MR 会显示所属项目。
- **个人视图**可以保存范围、项目与版本，给某个事项关联测试工单、MR 或前置 MR。简报变化使用同一筛选范围的本机快照生成 Markdown，可复制到现有工作流。
- **看板**按版本分区、版本内按状态分组的单列表格（可折叠状态分组，按项目区分同名版本），支持项目、类型和排序筛选；点击主题可滑出右侧详情抽屉直接查看 MR/讨论/属性或跳转工作台；切换到「已关闭 / 全部」时默认加载近 90 天更新（可调至 30/180 天或全部）。点击顶部状态或 MR 统计可筛出对应工单（不展示逾期提示）。
- **搜索**适用于两个视图，支持编号和标题。按 `/` 聚焦搜索框，按 Esc 清空。
- **元信息胶囊**：issue 状态（带状态点与柔和语义色的胶囊）、项目、版本（等宽 chip）、分支（`<i-mr>` 图标 + 等宽分支名，多条 MR 时合并为 `+N`）、issue 编号统一以 chip 展示，工作台行/详情、评审跟进左栏/详情、看板表格与侧滑抽屉一致；看板行首 `#编号` 为 chip。
- **工作台标签筛选**支持多选（命中任一标签即可），筛选条为中性按钮 + 状态圆点；标签文案统一为明确语义（`Draft 待转正式`、`未解决讨论`、`Draft CI 失败` 等），不再展示「已逾期」。
- **标题稳定**：工单主题（中文）是主标题，不再先显示 MR 英文标题再切换——评审跟进的 `issue` 摘要（编号/名称/状态）持久化在服务端状态里，服务重启后首个响应就带主题（冷缓存最多等 1.5 秒补齐），缓存过期时沿用旧值并后台刷新，前端轮询响应缺 `issue` 时也沿用上次结果；工作台首屏等核心数据源（工单 / MR / 角色）取齐后才首次投影，等待期间显示「正在同步事项…」，不会先渲染一批 MR 行再被工单行替换。
- **清理 worktree（脏工作区）**：`paused_dirty_worktree` 的主按钮是「暂存改动并重试」，点击后先弹出确认框，说明会把该 worktree 的全部未提交改动（含未跟踪文件）`git stash push --include-untracked` 后再重试，并附一段**可复制的终端命令**（`cd <worktree>` / `git status --short` / `git stash …` / `git fetch gitlab <branch> && git reset --hard FETCH_HEAD`），可复制命令自行处理而不让 Runner 代劳。确认后请求经 Runner 心跳下发执行，成功后自动重新检查并排队；失败保留 `paused_dirty_worktree` 与错误说明。命令只读取 `lastReason` 里的 worktree 路径与源分支，不执行远程写操作（fetch 仅更新本地跟踪引用、reset 只改本地 worktree）。
- **评审跟进左栏**每项按“状态 → 工单主题 → MR 标题 → 编号/状态/分支”排布：首行是状态（已通过、Draft 待移除、CI/AI 审查中、缺 worktree 等）加 `!MR`，中间是 Redmine 工单主题（主）和 MR 标题（次，等宽小字），底行是 `#工单` 编号 chip、工单状态胶囊和分支 chip；已通过项整体弱化，状态一眼可扫。详情页可点击跳转工单；顶部计数含 Draft 跳过项（tooltip 已注明）。
- **URL 状态**：当前页签、工作台队列/项目/版本/标签/搜索/选中项写入 query string，刷新保持、可分享、浏览器前进后退可用。
- **移动端适配**：窄屏（≤900px）工作台与评审跟进页自动切换为「列表 + 详情」纵向布局，点击事项后自动定位到详情；看板在 ≤900px 将七列表格改为卡片行，筛选下拉与视图面板改为底部面板，看板抽屉全屏、CI 弹窗改为底部抽屉；顶部导航、队列工具栏、操作按钮与表单控件使用触屏尺寸，输入框与选择器 16px 防止 iOS 自动放大，320–390px 窄屏无横向溢出。
- **工作台标签页**：`←/→` 方向键可切换页签，列表与评审跟进的 MR 使用 listbox/option 语义；「移除跟进」「重置轮次」有二次确认。
- **MR 徽标**可跳转到 MR 页面，冲突和未解决讨论使用不同图标。点击 `CI` 可查看失败和运行中的 job 数量，选择「仅看失败」并在行内查看失败原因。
- **折叠**：点击版本行或状态列头收起/展开，偏好自动记忆
- **同步**：右上角按钮强制刷新；页面可见时每 5 分钟自动同步
- **工作台 MR 详情**：自动同步复用 15 分钟内的详情缓存。列表发现 MR 或流水线变化时提前查询，运行中的 CI 每轮复查。手动同步立即拉新。
- 页脚的构建号（如 `b0910.3`）用于核对页面版本

### 本机 worktree

通过本机地址打开工作台可查看分支匹配的 worktree，并复制路径以及包含工单、MR 和下一步的 Codex 上下文。关注、关联、保存视图和简报快照存放在当前浏览器里。

启动时设置 `WORKBENCH_REPOS` 指定允许读取的 Git 仓库根目录。macOS 和 Linux 使用冒号分隔，Windows 使用分号分隔：

```bash
HOST=127.0.0.1 WORKBENCH_REPOS="/path/to/repo-one:/path/to/repo-two" node start.js
```

默认通过本机地址使用工作台。私有内网部署可用 `WORKBENCH_HOSTS` 指定工作台访问地址，例如 `192.0.2.10:7788`，多个地址用逗号分隔。这样通过指定地址访问时默认进入工作台，可以使用队列、全局查找和简报。worktree 仍在浏览器通过本机地址访问服务时提供。

设置 `WORKBENCH_COMMIT_PROJECT`（如 `group/project`）后，可点击「补查提交」，按提交邮箱查询该项目近 180 天有更新的开放非 Draft MR，并复用一小时内的成功结果。服务默认使用 GitLab 当前账号邮箱，可用 `WORKBENCH_COMMIT_EMAIL` 指定提交使用的邮箱。

## 常见问题

| 现象 | 处理 |
|------|------|
| 显示「MR 状态不可用」 | 执行 `glab auth login --hostname 你的GitLab地址`；或同时设置 `GITLAB_URL` 与 `GITLAB_TOKEN` 环境变量 |
| 页面疑似未更新 | 核对页脚构建号后强制刷新（页面以 no-store 下发，通常不会发生） |
| 数据不是最新 | 后端有 60 秒缓存，点击右上角同步按钮立即刷新 |
| 提示未登录或会话过期 | 重新输入管理员口令；若手机时间异常导致 Cookie 提前失效，请校准系统时间 |
| 更换电脑使用 | 上游凭据留在服务端；浏览器用 `WEB_PASSWORD` 登录一次即可，无需复制 Runner Token |
| 忘记口令或想让所有设备重新登录 | 修改服务端 `WEB_PASSWORD`（或 `WEB_SESSION_SECRET`）并重启 |

## 服务器部署（可选）

如需长期运行，可部署到服务器。

### Linux

```bash
scp -r redmine-dashboard/ user@server:~/
ssh user@server
cd redmine-dashboard
REDMINE_URL=https://你的Redmine地址 REDMINE_API_KEY=你的key nohup node server.js > board.log 2>&1 &
```

### Windows

拷贝目录并安装 Node.js 后，使用 [NSSM](https://nssm.cc/) 注册为 Windows 服务（开机自启）：

```bat
nssm install redmine-board "C:\Program Files\nodejs\node.exe" "C:\redmine-dashboard\server.js"
nssm set redmine-board AppEnvironmentExtra REDMINE_URL=https://你的Redmine地址 REDMINE_API_KEY=你的key
nssm start redmine-board
```

> 注意：服务器可从公网访问时，务必添加访问控制（防火墙白名单、SSH 隧道或 Nginx + Basic Auth），否则工单数据将对所有能访问该端口的用户可见。

### AI Review 评审跟进（177 看板 + Mac Runner）

支持由内网服务端（如 177）0-Token 巡检 `web-ai-review` 与讨论状态，Mac 本机通过 `review-loop-runner.js` 主动出站领取任务并调用 `agy`（默认）或 `claude` 单轮收敛：

1. **服务端（177）** 启动时设置：
   ```bash
   WORKBENCH_HOSTS=172.16.3.177:7788 \
   WEB_PASSWORD=<管理员口令> \
   REVIEW_LOOP_TOKEN=<自定义随机机器密钥> \
   REVIEW_LOOP_DEFAULT_RUNNER=agy \
   node start.js
   ```
2. **Mac 本机 Runner** 在同目录创建 `.runner.env`（已加入 `.gitignore`）：
   ```env
   DASHBOARD_URL=http://172.16.3.177:7788
   REVIEW_LOOP_TOKEN=<与服务端一致>
   RUNNER_REPOS=/Users/shiwj/Documents/workspace/Scutech/dbackup2
   # 可选：看板「准备 worktree」自动创建 worktree 的根目录，默认 ~/.local/state/mr-review-loop/worktrees
   # RUNNER_WORKTREE_ROOT=/Users/shiwj/.codex/worktrees
   # 可选：claude 无人值守权限（默认 dontAsk；走非 Claude 网关时 auto 模式无法做服务端安全检查，会拒绝 Bash）
   # CLAUDE_PERMISSION_MODE=dontAsk
   # CLAUDE_ALLOWED_TOOLS=Bash,Read,Edit,Write,Glob,Grep,TodoWrite,Skill,WebFetch,WebSearch
   ```
   然后运行 `node review-loop-runner.js`；或使用 macOS `LaunchAgent` 注册开机自启与崩溃保活：
   ```bash
   bash runner-service.sh install   # 安装并立即启动（支持 start/stop/restart/status/logs/uninstall）
   ```
3. **浏览器看板**：在使用 `WEB_PASSWORD` 登录后，点击工作台顶部「评审跟进」按钮打开 Runner 控制台，即可查看本机 Runner 的 PID / 运行时长 / 已检出分支、在看板内直接「暂停接单 / 恢复 / 中止当前任务 / 重启 Runner」，并在任意开放 MR 上开启跟进及随时切换 `agy` / `claude`。浏览器不再需要也无法接触 `REVIEW_LOOP_TOKEN`。
   - 若评审跟进的 MR 的源分支尚未在本机检出为 worktree，Runner 会将跟进项置为「缺少 worktree」而不是笼统的执行失败，并写入任务日志；在看板点击「准备 worktree」后，Runner 会在下次心跳自动创建本地或远端已有分支的 worktree（不会自动 fetch、不会动脏工作区），成功后会重新检查并自动入队，也可以手工建好后等待心跳自动唤醒。
   - 若远端分支被 rebase/更新导致本地 worktree HEAD 与 MR head 不一致，Runner 预检会直接置为「本地 worktree 与远端不一致」；在看板点击「同步 worktree 并继续」后，Runner 仅在 worktree 干净时 fetch 源分支并 reset 到远端最新提交，然后自动重新入队。
   - 状态与主操作统一：预检类暂停（缺 worktree / worktree 落后 / worktree 脏）不会被定时巡检冲掉，并分别映射为「准备 worktree」「同步 worktree 并继续」「清理后重试」；Draft、人类评论、CI/AI 审查失败给对应 MR 链接；轮数上限给「重置轮次并继续」；超时/手动中止/通用暂停给「重新执行」；`waiting_review` 且「当前提交已处理过」时停用「立即检查」重跑或推送新提交，而不是无动作等待。Draft 在服务端硬拦截（即使 `web-ai-review` 已有产物也不派单）；Runner 脏检查会忽略未跟踪的 `.DS_Store` / `Thumbs.db` / `.workbuddy/` 杂项，其余改动会在暂停原因中列明。
   - 收敛与关闭讨论：check-html / build-html / web-ai-review 均成功且未解决讨论清零时立即判为收敛，不等待 check-e2e 等其他 job（但任一必过 job 失败或整条流水线 failed 时会停在 `ci_failed`，不会误判收敛）；MR 存在合并冲突或需要 rebase 时进入 `paused_conflict`，不派单也不判收敛，解决后下次巡检自动恢复；`code-ai` 讨论按 web-code-review 规范由下一轮 `web-ai-review` 复核后自动 resolve，若复审结束但讨论仍未关闭则进入「待确认关闭」，看板提供「确认已解决并关闭讨论」（仅处理已回复的 `code-ai` 讨论，存在人类评论时拒绝）。
   - 未解决评论批次修复：存在未解决评论时，评审跟进主操作区提供「修复这 N 条评论」按钮，N 为当前全部未解决人工评论与尚未回复的 `code-ai` 评论数量。点击后把当前需要处理的全部未解决评论一次性提交给 Runner（绑定 discussionId / rootNoteId / 线程内容快照），避免把剩余 `code-ai` 评论拖到下一轮；已被当前账号回复、等待复审的 `code-ai` 线程不重复纳入。Runner 只处理该批次并回复目标讨论；新提交的 `web-ai-review` 成功后，看板服务端自动关闭该批次中仍未解决且已有本轮 Runner 回复的目标讨论，人工 Reviewer 在目标线程内追加的确认或回复不会阻止关闭。点击按钮之后才新增的普通人工讨论仍保持人工处理，不会被无条件自动关闭。
   - 可观测性与流式进度：Runner 使用 `--output-format stream-json` 解析执行器事件，把读取、修改、命令和测试结果压缩成简短活动摘要；仅当摘要变化时每 2 秒上报最多 4KB 尾部，等待阶段显示“正在等待模型返回进度…”，执行命令与日志路径收进技术细节。状态文件在仅日志尾部变化时不重写。每次执行结束后保留最近 8 条会话记录，包含耗时、退出码、结果原因、commit、改动文件列表、diff stat 与日志尾部，完整日志留在本机日志目录；默认保留最新 200 个、14 天内的日志（`RUNNER_LOG_MAX_FILES` / `RUNNER_LOG_RETENTION_DAYS` 可调），状态与活动日志尾部均有长度上限。
   - 最多跟进轮数与去重：每个新的评审跟进项默认最多跟进 10 轮（`REVIEW_LOOP_MAX_ROUNDS` 可改，范围 1–50），也可在评审跟进详情「模型配置」或工作台 MR 配置里按项调整（3/5/8/10/15/20 轮）。轮数只统计 AI 实际介入过的轮次（`pushed`/`rebutted`/`paused_*` 等）；`dirty_worktree`、`no_worktree`、`stale_worktree` 等预检暂停不计入轮次、不写已处理标记，修正后点「立即检查」或自动巡检会重新排队同一提交；只有 `pushed` 等结果才会用上次处理的旧 headSha 去重，避免同一提交被反复派单。

## 实现原理（进阶）

### issue 与 MR 的关联规则

后端全量分页拉取当前用户创建的开放 MR 并合并近期 100 条历史 MR，前端按以下优先级匹配：

1. issue 自定义字段「分支名称」与 MR 分支名精确相等（依赖实例配置，字段不存在时自动跳过）
2. MR 标题中的 `Refs #编号` / `Fix #编号` 引用
3. 分支名中的数字段（如 `hotfix/101-xxx` 匹配 issue #101）

命中任一规则即挂载徽标，多级命中自动去重。

### 性能设计

| 机制 | 说明 |
|------|------|
| 并发分页 | Redmine 分页并发拉取（上限 6），耗时约从 N×RTT 降至 2×RTT |
| 聚合缓存 | overview / recent 结果内存缓存 60 秒，`?force=1` 绕过 |
| MR 缓存 | MR 列表缓存 120 秒；CI 查询按需加载并缓存 60 秒 |
| 两段式渲染 | 先渲染任务卡片，MR 数据到达后增量补充徽标 |

### 文件说明

| 文件 | 作用 |
|------|------|
| `start.js` | 通用启动入口：读取凭据并启动服务，三平台命令一致 |
| `server.js` / `workbench-server.js` | 后端：代理 Redmine / GitLab API、聚合缓存和本机 worktree，零 npm 依赖 |
| `auth.js` / `state-store.js` | 管理员会话与 Runner Token 隔离；状态 schema 迁移、单实例锁与按 key 互斥 |
| `index.html` | 页面骨架与视图模板（Alpine.js + 内联 SVG） |
| `board.js` / `board.css` | 看板、近期动态、CI 弹窗与设计系统样式 |
| `workbench.js` / `workbench.css` | 工作台、全局查找、简报与工作台样式 |
| `vendor/` | 本地化 Alpine.js 3.14.9 及 collapse 插件（零外部 CDN 依赖） |
| `Redmine看板.command` / `start.bat` / `start.sh` | 各平台双击启动包装 |
| `.env.example` | 环境变量配置模板 |

## 开发注意事项

- `*.bat` / `*.ps1` 必须保持 CRLF 换行：cmd.exe 解析 LF 换行的批处理会把多行合并为一条执行。已通过 `.gitattributes` 锁定入库字节，在 macOS / Linux 上编辑这些文件时需确认编辑器不会转换换行符
- `.command` / `start.sh` 保持 LF 换行
- 发版时更新页脚构建号（如 `b0910.3`）：页面以 no-store 下发防止缓存，构建号用于核对客户端（尤其是手机 Safari）是否拿到最新版本
- 移动端视觉验证须使用 WebKit 引擎（如 Playwright 的 `webkit`，与 iOS Safari 同源）：Chrome 移动模拟在 select 渲染、行高计算等细节上与 iOS 存在差异，可能遗漏真机问题

## 许可证

[MIT](LICENSE)
