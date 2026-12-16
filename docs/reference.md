# qubius 参考手册

配置字段、会话行为、页面功能和 HTTP 接口的完整说明。入门请先看 [README](../README.md)。

## 配置

### config.yaml

- `listen` 只能是 `127.0.0.1` 或 `localhost`。
- `allowedHosts` 未配置时默认只允许 `127.0.0.1`、`localhost`、`[::1]`，防止 DNS rebinding；显式空数组会启动失败。只校验 `/api` 请求（静态资源不受限）。通过局域网、反向代理或公网域名访问时必须显式列出实际主机名，并保留 `127.0.0.1`（部署脚本的健康检查用）。部署页的「公网域名」由模板直接写进 `config.yaml`；「额外允许的访问域名」写进 env 的 `QUBIUS_ALLOWED_HOSTS`，启动时和这里的列表合并（配置文件里的显式列表保留，env 只追加），所以重新部署不会把额外域名冲掉。lan-proxy 会把 Host 改写成 `127.0.0.1:<port>`，edgectl 转发原域名。升级后如果公网入口突然 403，先在部署页「当前环境」看实际生效的列表。
- 登录统一由 `deploy/lan-proxy.mjs` 的密码表单负责：外网域名和局域网地址都是同一个登录页、同一份密码。服务端实例只监听回环地址，没有 API 访问令牌、Bearer 或 Basic 认证；旧配置里的 `auth` / `authToken` / `QUBIUS_AUTH*` 会被忽略。
- `terminal`：浏览器「命令行」页的开关，默认开启。写 `terminal: false`（或环境变量 `QUBIUS_TERMINAL=0`）后不创建 PTY，顶栏不显示入口，`/api/terminal` 返回 404；配置文件里的值优先于环境变量。
- `dataDir` 放会话、worktree、普通对话目录和运行期数据。默认是 `<configDir>/data`，即 `<checkout>/.qubius/data`（副实例在它自己的 checkout 里）。quickstart 和部署向导会把实际路径写进 env 的 `QUBIUS_DATA_PRIMARY`；`make deploy`/部署任务按 env 重新渲染 `config.yaml`，env 里没有该值时用默认目录，不会自动沿用只在 `config.yaml` 里写过的自定义路径。手工启动（`make run`/`npm start`）以实际加载的 `config.yaml` 的 `dataDir` 为准（仓库根有旧 `config.yaml` 时优先）。部署时如果新数据目录与当前 `config.yaml` 不同、旧目录里还有会话，服务端会返回 409 要求显式确认，避免“重新部署后会话全没了”；部署页会询问是否先把旧数据迁移到新目录。迁移只复制不删除，旧目录原样保留；会话、图片、收件箱等实例数据会复制，`worktrees/`、`unit-worktrees/`（可由 git 重建）和 pid/日志/锁等运行期文件不迁移；目标里不比源旧的文件保持原样，重复迁移会追平旧目录里更新的文件。该检查只看会话，不检查设置文件。配置文件和运行设置都放在配置目录（`settings.json` / `settings-secondary.json`、偏好配置 JSON），不在 `dataDir`；`make config` 会列出全部实际路径。
- `projects` 是白名单，可省略，页面不能提交别的路径。每个项目可写 `permission`：`default`（改动和命令需确认）、`acceptEdits`（工作区内自动通过，默认）、`plan`（只规划）、`auto`（模型判断不了时再确认）、`bypassPermissions`（全部允许）。**`acceptEdits` 只是降低误操作的启发式规则，不是沙箱**：工作区内的 `npm` / `make` / `curl` / `git -c ...` 等命令会直接执行，agent 也能先改 `package.json`、`Makefile` 再执行；对不可信仓库请改成 `default`，或用专用系统用户 / 容器运行。页面改过的级别存在配置目录的 `project-permissions.json`（`<configDir>/project-permissions.json`），优先于配置文件。非 git 目录可写 `isolated: true`，每个对话使用 `<path>/<对话 id>` 独立子目录，不建 worktree，可并行。
- `projects[].worktree`：git 项目的 worktree 准备。`include` 把主检出里存在且被 `.gitignore` 忽略的文件/目录复制到新 worktree（tracked、不存在或未忽略的跳过并记 warning）；仓库根的 `.worktreeinclude` 每行一个相对路径，空行和 `#` 注释忽略，会和 `include` 合并。`sharedDirectories` 为已存在且被忽略的目录在 worktree 同路径建立符号链接（Windows 用 junction），不复制大目录。`setup` 在 worktree 目录里用 shell 执行，默认超时 300 秒（`setupTimeoutSeconds`，范围 1–3600）；非 0 退出或超时会让对话创建失败并清理 worktree。所有路径必须是仓库内的相对路径，绝对路径和 `..` 会被拒绝。`.worktreeinclude` 由仓库内容控制，可能把主检出的 gitignored 文件复制进 agent 工作区；只对可信仓库使用。新建、分叉以及归档恢复时真正新建的 git worktree 都会执行准备；已经存在的目录不会重复执行。
- 主页的「管理项目」可以在运行期添加或删除本机的 git 仓库：服务端校验目录后写入额外项目文件（`QUBIUS_PROJECTS_FILE`，未配置时是 `<configDir>/projects.yaml`），项目列表立即更新；之后手工修改该文件也会热加载，都不需要重启实例。添加时只填路径：名称取 git 仓库根目录名（输入子目录时也取真正的仓库名），id 由名称自动生成（小写字母、数字、连字符；重名时追加 `-2`、`-3`…，纯中文等推不出时生成 `repo-<8 位十六进制>`），不需要手工填写。目录不存在会自动创建（包括缺失的上级目录），并 `git init -b main`、提交一个空初始提交；已存在的目录仍必须是 git 仓库。也可以「新建仓库」：填仓库名称和母目录（不含仓库名），服务端在 `<母目录>/<仓库名称>` 建目录、`git init -b main` 并提交一个空初始提交（保证能直接建会话 worktree），再写入项目文件。仓库名称可按规则压成项目 id，压不出时生成兜底 id。母目录必须已存在，目标目录不能已存在。额外文件里的同 id 项目覆盖 `config.yaml` 里的定义；`config.yaml` 自带的项目和内置「普通对话」只能在配置文件里改，不能在这里删除。列表里的非内置项目可以用「上移 / 下移」调整顺序（内置「普通对话」固定在最前），顺序保存在配置目录的 `project-order.json`，项目列表页和总览分组都按这个顺序显示。
- `projectRoots`：运行期新增项目/新建仓库只允许落在这些目录下，例如 `projectRoots: [~/code, /srv/repos]`。相对路径按配置文件所在目录解析，支持 `~/` 和 `~`，不支持 `~user`；写了该字段就不再读取 `QUBIUS_PROJECT_ROOTS`，显式空数组表示拒绝所有新增（fail-closed）。不写时依次回退到 `QUBIUS_PROJECT_ROOTS`、用户主目录、配置目录和数据目录。页面「设置 → 其他 → 允许新增项目的根目录」里保存的列表优先于这里的配置（每行一个，支持 `~/` 和绝对路径，留空表示清除、回退到 `config.yaml` / 环境变量 / 默认目录），保存后立即生效、不需要重启。在「管理项目」里添加项目或新建仓库被根目录拦下时，页面会弹窗确认是否把目标的父目录追加进白名单，确认后自动重试。
- 「普通对话」是内置项目 `chat`，始终排在项目列表第一位，目录为 `<dataDir>/chat`，每个对话在 `<dataDir>/chat/<对话 id>` 下运行，归档时只删该子目录。自己定义 `id: chat` 会覆盖内置入口。
- `maxConcurrent`：同时进行的对话数，默认 4，超出排队。这里只作为设置文件的初始默认值；之后在页面「设置」里改「并发上限」，保存后立即生效，不需要重启或重新部署。
- `limits`：`transcriptBytes`（单会话序列化总字节，默认 8388608）、`transcriptMessages`（消息条数，5000）、`messageText`（单条正文，200000）、`requestBodyBytes`（JSON 请求体，28000000）、`historyPage`（详情首帧/历史翻页条数，200）。可用 `QUBIUS_LIMIT_TRANSCRIPT_BYTES`、`QUBIUS_LIMIT_TRANSCRIPT_MESSAGES`、`QUBIUS_LIMIT_MESSAGE_TEXT`、`QUBIUS_LIMIT_REQUEST_BODY`、`QUBIUS_HISTORY_PAGE` 覆盖；超出范围或非正整数时启动报错。这里只作为设置文件的初始默认值；之后在页面「设置 → 高级限制」修改，保存后立即生效，不需要重新部署。
- `approvalTimeoutMinutes`：等待确认（提问/授权）的超时，默认 0（一直等待，不自动拒绝，界面上也不显示倒计时），范围 0–1440，大于 0 时超时自动拒绝。部署向导会写进 `QUBIUS_APPROVAL_TIMEOUT_MINUTES`，配置文件没写时也生效。这里只作为初始默认值；之后在页面「设置」修改，保存后对新的确认立即生效。
- 登录入口：部署页的「启用登录入口」写 `QUBIUS_START_LAN`，凭据写到 `<configDir>/lan-proxy.credentials`（内部固定用户名 `qubius`，登录页只要求密码，`0600`）。自动生成的密码只在部署响应的 `oneTime.lan` 里返回一次；`GET /api/deploy` 返回 `lanAuthPasswordSet` 和供页面密文回显的 `lanAuthPasswordCurrent`。命令行 `make deploy-lan` 缺凭据时会自动生成并在终端打印一次。
- `role`：`primary`（默认）或 `secondary`。副实例需要 `secondary.primaryRepo`；`secondary.primaryRef` 默认 `main`。
- `machineId`：会话分析写入 PostgreSQL `qubius_events.machine` 的机器标识，默认取 `os.hostname()`，可用环境变量 `QUBIUS_MACHINE_ID` 覆盖；优先级是 `config.yaml` > 环境变量 > hostname。显式配置必须是 1–128 个字符且不含控制字符。它只影响分析入库，与 `role`（primary/secondary）是两个正交维度；启动时固定，设置页只读展示，修改后需重启。已有事件表会在下次写入前自动补 `machine` 列，历史行是空串（来源未知）。
- `archive`：`dir` 是归档根目录，`retentionDays` 是会话列表的保留天数（作用于本机 SSD 副本），默认 30，到期后会话归档到这里（冷存储）并永久保留；`archive.instance` 默认主实例 `main`、副实例 `bak`。不配置则不归档、不自动删除旧会话。`retentionDays` 只作为初始默认值，之后可在页面「设置」修改；归档目录本身仍由部署配置决定。归档目录不存在时首次整理会自动创建，创建工作目录或写入探针失败才判为不可写，此时保留本机 SSD 上的会话并报告失败。

### 登录入口

外网域名和局域网地址都先经过 `deploy/lan-proxy.mjs`：未登录时显示同一个密码表单，成功后写入 HttpOnly Cookie（默认 30 天，`LAN_PROXY_SESSION_DAYS` 可调）。密码只有一份，保存在 `<configDir>/lan-proxy.credentials`（内部固定用户名 `qubius`，`0600`）；登录页不要求用户名。修改密码后凭据文件的签名密钥随之变化，所有旧 Cookie 立即失效；lan-proxy 每个请求前重读文件，主副实例都不需要重启。

部署页可以设置或修改密码，必须输入两次且一致（8–128 个字符）。服务端实例只监听回环地址，不再提供 API 访问令牌、Bearer、Basic 或其它第二套校验；本机命令行直连回环地址即可使用。

### 模型接口与设置

页面「设置」里可保存多套接口，每套有名称、类型、地址、API key 和该地址上的多个模型名。开对话时选择一套接口、一个模型，再选 effort（`low` / `medium` / `high` / `xhigh` / `max`）。密钥写入配置目录的 `settings.json`（副实例 `settings-secondary.json`，权限尽量 `0600`；旧版本在 `dataDir/secrets.json`，启动时自动迁移），设置读取接口在通过鉴权的请求中返回已保存的密钥，供页面展示和切换。已保存的密钥默认以密文显示：保留前 4 位和后 4 位，中间用固定长度的圆点遮挡（如 `sk-a••••3f9d`）；密钥不足 8 位时整段遮挡，不显示首尾片段。输入框右侧的眼睛按钮始终可用，点一次显示完整明文，再点一次回到密文；切换只影响显示，不改动已保存的值。输入框留空保存表示沿用旧密钥；开始输入新密钥时按新值保存。

接口类型有七种。**Anthropic 兼容**（默认）：地址作为 `ANTHROPIC_BASE_URL` 传给 Agent SDK。**本地模型（local）**：给 llama.cpp 等本机或局域网服务使用，地址可以直接填 `http://127.0.0.1:<端口>` 或局域网 IP，API key 可留空（服务启用 `--api-key` 时填同一个值）。协议与 Anthropic 兼容一致，llama-server 会提供 `/v1/messages` 和 `/v1/messages/count_tokens`；选这个类型不需要再设置 `QUBIUS_UPSTREAM_ALLOW_PRIVATE` 就能在设置页测试连接。本地模型请求也会经过服务内置的回环代理转发，代理会把 `tool_reference` 等本地模板不支持的内容块换成文本，避免上游 500。**本地模型池（local-pool）**：不对应单个地址，只填模型名；服务端在本机回环地址起一个池代理，把所有支持该模型的 `local` 接口作为候选。代理按「模型 + system + 第一条 user 消息」给每个对话（主会话或子 agent）计算粘性键，同一对话始终回到同一个实例，因此 prompt cache 不会因为调度丢失；新对话优先去空闲实例，并行子 agent 会自动用上没有占用的卡。只有某个实例被删掉、模型不再支持，或上游返回 502/503/504/连接失败时才会重新分配；失败实例会冷却 30 秒，重试会落到其它健康实例。**Gemini**：只填 Gemini API key 和模型名；服务端在本机回环地址起一个适配服务，把 Anthropic Messages 请求翻译成 Gemini 原生 `generateContent`（含流式响应、工具调用、图片和 token 用量），再把结果翻译回 Anthropic 格式。Gemini 地址会自动补 `/v1beta`，一般保持默认的 `https://generativelanguage.googleapis.com`。修改接口类型或地址时，留空的密钥会沿用原来的值，不需要重新填写。agy 不使用地址和密钥，切到 agy 时这两项会被清空；cursor 不使用地址、API key 可选；cli 不使用地址和密钥；从这三种切回其它类型需要重新填写地址和密钥。

**Antigravity（agy）**：走本机安装的 Antigravity CLI 无头模式，不需要填地址或 API key，只填模型 ID（以 `agy` 中可用的为准）。首次使用前在设置页的「Antigravity（agy）登录」里完成 Google 登录（也可以直接在终端运行一次 `agy`）；服务进程会按 `AGY_BIN` → `PATH` → `~/.local/bin/agy` 的顺序查找二进制。

agy 有两条调用路径：

- **普通模型（执行）**：在会话自己的工作目录里以 agent 模式运行（`agy --mode <mode> --disable-slash-commands --input-format stream-json --output-format stream-json --model <id>`，stdin 每行一条 `user` 事件）。运行中的会话跨消息复用同一个 agy 进程，不再每条消息重启整套运行时；会话停止、配置切换、并发槽释放或进程异常退出时关闭/重建进程，进程树在 Windows 上用 `taskkill /T` 一起回收。单轮调用（如 prl-role 执行角色）仍然用完即关。可以读写文件、执行命令，作为普通对话的主模型或执行模型、定时任务、批量监听审核、prl-role 执行角色都可用。项目权限映射：`plan` → `--mode plan`，`acceptEdits` → `--mode accept-edits`，`auto` → `--mode auto`，`bypassPermissions` → `--mode auto --dangerously-skip-permissions`，`default` 不传模式、交给 agy 自己的无头默认策略。无头模式没有交互确认，需要询问的操作会被 agy 软拒绝；对不可信仓库建议用 `plan` 或不要用 agy 执行。输出按 NDJSON 解析：正文增量、工具调用（`tool_info`）和结果写入对话记录，token 用量取自最终 `result.usage`。这条路径沿用用户自己的 `~/.gemini/antigravity-cli` 登录与配置，qubius 不读取也不转发 OAuth token。
- **只读文本（角色/规划）**：prl-role 的编排、子审核、集成审核三个角色、多模型讨论（discuss / dis-prl）的所有发言、会话标题总结，以及（配置了执行模型时的）主模型规划，仍然用严格纯文本调用：空临时目录 + `--mode plan --disable-slash-commands` + 会话级 `--settings` 拒绝文件读写、命令、网络和 MCP 权限，并在临时工作区写入匹配所有工具的 `PreToolUse` hook 直接 deny。这些调用彼此独立，每次仍起一个一次性进程，避免不同调用串到同一段 agy 对话里；审核拿到的 diff 里会额外附上未跟踪文件的内容（有大小上限）。

所有 agy 调用（持久会话的每一轮和只读文本调用）共用全局并发上限，默认 4，可用环境变量 `QUBIUS_AGY_MAX_CONCURRENT`（1..64）调整；空闲的持久会话进程不占名额。

执行路径里 agy 自己维护工具上下文和文件状态，qubius 每条消息会把此前的对话正文一起带上，因此回滚/分叉后新一轮不会继承旧 agy 会话的上下文。qubius 的确认面板、hooks 评审、文件检查点、会话记忆、prl/ser/plan 技能和 `consult_primary` 都依赖 Claude Agent SDK，对 agy 自己的工具循环不生效；配置了 agy 执行模型时这些工作流会按普通计划 + 执行退化处理。agy 不接收 effort（记录来源时省略档位），无头 stream-json 输入只收文本块，图片只以文字说明转告。

注意：Antigravity 条款在 2026-11-30 更新后明确允许通过受支持接口（ACP、无头 CLI `agy -p`、被其它 harness 当工具或子 agent 调用）运行未修改的 agy harness，同时仍禁止把 OAuth token/凭据用于第三方软件、修改或绕过 runtime、把 harness 当原始模型代理以及共享/池化/转卖额度；违规只暂停 Antigravity 访问并提供申诉（每账号一次）。但 2026 年 12 月仍有使用 ACP / 无头方式的个别停用报告，把个人版套餐接进第三方应用仍有风险，请自行评估合规性后再使用；希望零风险时请改用上面的 Gemini 接口 + API key。

**Cursor（cursor-agent）**：走本机安装的 Cursor CLI，不需要地址；API key 可选，填在配置里或在服务进程环境里设置 `CURSOR_API_KEY`，也可以在设置页的「本机 CLI 登录 → Cursor 登录」里完成浏览器登录（等同于在终端运行 `cursor-agent login`）。服务进程会按 `CURSOR_BIN` → `PATH` 里的 `cursor-agent` / `agent` → `~/.local/bin` 的顺序查找二进制。

cursor 有两条调用路径：

- **普通模型（执行）**：在会话自己的工作目录里以 agent 模式运行（`cursor-agent -p <prompt> --output-format stream-json --stream-partial-output --trust --model <id>`），可以读写文件、执行命令，作为普通对话的主模型或执行模型、定时任务、批量监听审核、prl-role 执行角色都可用。项目权限为 `bypassPermissions` / `auto` 时追加 `--force`，为 `plan` 时改用 `--mode plan`；其它级别交给 Cursor 自己的审批/沙箱策略。这条路径沿用用户自己的 `~/.cursor` 配置和登录凭据，不写隔离配置目录。
- **只读文本（角色/规划）**：prl-role 的编排、子审核、集成审核、多模型讨论发言和（没有执行模型时的）主模型规划，仍然用 `--mode ask` 在空临时目录里调用，并通过隔离的 `CURSOR_CONFIG_DIR` 拒绝读、写、命令、网络和 MCP。登录凭据由 Cursor CLI 写到用户级位置（Linux 是 `$XDG_CONFIG_HOME/cursor/auth.json`，macOS 在钥匙串），不在 `CURSOR_CONFIG_DIR` 里，所以隔离配置目录不影响读取登录。

执行路径的工具调用会以工具卡片写进对话记录，正文按流式增量显示；cursor 自己维护工具上下文，qubius 每条消息会把此前的对话正文一起带上，因此回滚/分叉后新一轮不会继承旧 cursor 会话的上下文。qubius 的确认面板、hooks 评审、文件检查点、会话记忆、prl/ser/plan 技能和 `consult_primary` 都依赖 Claude Agent SDK，对 cursor 自己的工具循环不生效；选了这些工作流时，cursor 只会看到提示词里的文字说明并按普通执行处理。登录时服务端用 `NO_OPEN_BROWSER=1 cursor-agent login` 拿到授权 URL，浏览器里完成后进程自己退出，设置页轮询结果，不需要复制授权码。另外，Cursor 的提示词通过命令行参数传入，超长内容会在 Windows 约 2 万字符、Unix 约 10 万字节处截断中间部分。

**通用 CLI Agent（cli）**：走本机安装并已登录的任意 CLI，内置 Codex 预设。设置里填写可执行文件、参数模板、工作目录、环境变量和输出格式；参数模板支持 `{model}`、`{prompt}`、`{cwd}`，没有 `{prompt}` 时把提示词追加到参数末尾。Codex 预设默认执行 `codex exec --json --skip-git-repo-check --model <id> <prompt>`，并按项目权限补沙箱参数：`plan` / 只读调用用 `--sandbox read-only`，`auto` / `bypassPermissions` 跳过审批和沙箱，其它用 `--sandbox workspace-write`。CLI 不需要 API key；输出格式为 `jsonl` 时按 Codex 事件解析正文、思考、工具和 token，`text` 时把 stdout 原样作为回答。执行路径和 Cursor 一样在会话工作区里读写文件和执行命令，可作为普通对话的主模型或执行模型、定时任务和批量监听的审核模型；暂不接 prl-role 角色团队和多模型讨论。

qubius 不维护自己的代理设置：服务端和 Agent SDK 子进程都原样继承服务进程的 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` 等环境变量。Node 22.21+ 下服务端内置 `fetch` 靠 `NODE_USE_ENV_PROXY` 开关生效，qubius 启动时如果没设置会自动补成 `1`（显式设为 `0` 可让服务端请求忽略代理环境变量）。出站路由完全由机器或部署环境决定，需要按目标域名分流时由本机/内网的代理路由统一处理；没有配置代理时直接连接。Gemini 适配层、「测试」和「查询余额」的服务端请求也遵循同一套环境变量。旧设置文件里的 `proxy` 字段和每套接口的 `systemProxy` 字段会被忽略，下次保存设置时清除。

每套接口可填四个可选价格（输入、输出、缓存读、缓存写，美元/百万 token）；填了之后「总览」按 token 估算成本，留空只显示 token。每套接口的「测试」按钮会发一条最小请求验证地址、密钥和模型名，不回显密钥。

设置里可配「并发 / agent 上限」（1–256，默认取 `config.yaml` / `QUBIUS_MAX_CONCURRENT`，未配置时为 4）。同一个值控制两件事：同时进行的对话数，超出的对话排队；顶栏左上角「运行中 / 上限」里的 agent 上限。保存后立即生效，调高后排队中的对话马上开始，调低不会打断正在运行的对话。除了设置页，顶栏的这组数字本身也可以直接点击：点击后原地展开输入框，填 1–256 的整数，回车或「保存」立即生效，Esc 或「取消」收起；不需要进入设置页，也不会弹出对话框。

设置里还可以修改以下运行参数，保存后都不需要重启或重新部署；`config.yaml` / 部署环境里的同名配置只作为首次启动的默认值：

- 「确认超时」：等待提问/授权多久自动拒绝（0–1440 分钟，默认 0 表示一直等待），对保存后新出现的确认生效，已经挂起的确认保留原时限。
- 「归档目录」：会话冷备的根目录，留空表示不归档；保存后立即生效。修改目录时，如果旧目录已有归档，会提示选择迁移到新目录、保留旧数据或删除旧数据；迁移只移动当前实例的 `<归档目录>/<实例>`，跨文件系统时先复制并校验再删旧目录。
- 「归档保留天数」：会话在本机保留多少天后归档到冷存储（1–3650 天）；未配置归档目录时不生效，保存后下一轮整理（最多 1 小时）按新天数判断。
- 「命令行页」：浏览器里的完整 shell 开关；保存后立即生效，关闭会结束正在运行的命令行会话。
- 「普通对话记忆」：允许内置「普通对话」检索当前实例里其他未归档会话；默认关闭，保存后下一轮生效。详见「普通对话的会话记忆」。
- 「高级限制」：单会话总字节、单会话消息条数、单条消息字符数、请求体字节数、历史分页条数。新请求按新的请求体上限处理，旧会话在下次加载或保存时按新的条数/字节上限收敛。

顶栏左上角显示所有对话里正在运行的 agent 总数/上限：运行中的主 agent 各算一个，运行中的子 agent 也各算一个；等待确认或只剩后台子 agent 的主 agent 不计入。超限用警告色提示（只用于显示，不阻止 agent 启动）。计数右侧显示所有 agent 当前输出速度的合计（tokens/s，按流式增量估算的最近 2 秒平均值），没有输出时隐藏。主 agent 按流式增量累加；SDK 不下发子 agent 的流式增量，子 agent 的正文、思考和工具输入只能整块到达，服务端按字符估算后摊到这一块生成的时间里再计入窗口，因此显示的是它这一块的平均速度。速度只在服务端估算，不扫描历史正文。

## 会话机制

git 项目每次新建对话会执行 `git worktree add`，目录固定为 `<dataDir>/worktrees/<项目 id>/<对话 id>`（不能放进仓库，git 不允许 worktree 嵌套）。分支名是 `qubius/<对话 id>`；旧会话仍沿用 `qoder/<对话 id>` 或 `remote-coder/<对话 id>`，提交、推送、恢复和删除继续兼容。SDK 的 `cwd` 指向 worktree，`projectConfigRoot` 指向项目主检出，主目录的 `.claude/` 和 MCP 仍生效。

非 git 目录同时只能有一个进行中、排队或等待确认的对话；`isolated: true` 的项目不受限。

每个对话通常是一条 Claude Agent SDK 会话（执行模型是 cursor 时改由本机 cursor-agent 在同一个 worktree 里执行），主代理可把互不依赖的子任务交给并行子 agent。页面根据 `task_started`、`task_progress`、`task_notification` 显示子任务并计算状态：

- **排队**：等待并发槽位。
- **进行中**：当前轮还在跑，或还有未结束的子 agent。
- **本轮完成**：主结果成功，且没有失败或仍在跑的子 agent。
- **已停止**：用户在轮次中主动停止，不算失败；已完成的对话不会被关闭空闲进程改写成停止（旧版本遗留的错误状态会在启动读取时恢复）。
- **失败**：主结果错误，或子 agent 失败且主回合已结束。
- **等待确认**：工具碰到工作区外路径，或模型提问。

对话页的子任务列表默认收起，标题显示完成数/总数。展开后每一行显示状态、最近工具、累计 token 和运行时间（运行中每秒续算）；再点开某一行会显示它的完整记录：提示、思考、工具调用和结果。记录来自 SDK 落盘的 sidechain transcript，运行中每 2 秒刷新，服务端只返回尾部最近一部分；进程刚启动、旧记录已被清理或服务重启后读不到时显示占位文案。子 agent 的正文、思考和工具输入同样计入顶栏的总输出速度：SDK 只下发完整消息，服务端按块估算并均摊到它生成的时间里。

输入区可切换工作流：普通、`prl`（并行开发 + 一对一评审，配置执行模型时由主模型按单元评审）、`swarm`（动态拆解 + 每个单元独立 worktree 并行开发 + 按依赖合并后集成评审）、`ser`（串行开发 + 一对一评审，配置执行模型时同样由主模型按单元评审）、`plan`（只出计划和独立评审，不改代码，配置执行模型时由主模型制定计划）、`prl-role`（四角色分工：编排拆解 + 执行开发 + 子审核 + 集成审核，执行者会真正修改工作区）。工作流在 prompt 真正执行时生效，不因排队提前切换。详情页输入框上方有进度条，折叠显示阶段/当前子任务/用时，展开显示各单元的开发、评审状态和修复轮次（配置可协作的执行模型（非 cursor）时，`prl` 和 `ser` 都不再有评审子任务，每个单元显示开发子任务、主模型评审阶段与修复轮次，评审结论以「主模型评审」消息出现在对话记录里；`plan` 仍保留一个只读的计划评审子 agent）；配置执行模型时，进度条还会显示主模型拆解、评审或制定计划的等待状态，`plan` 制定/修订期间底部显示「主模型制定计划中」；单元行在等待评审时显示「待评审」胶囊、评审退回后显示「待修复」胶囊，`prl` 顶部阶段显示「并行评审」「修复复审」、`ser` 按串行顺序逐个推进，集成阶段有单独的「集成评审」行；每条评审记录带轮次与「通过」/「需修改」结论。子任务 description 用 `[wf:prl:1/4:dev]`、`[wf:ser:1/4:dev]`、`[wf:plan:1/1:review]` 这类标签关联单元。也可在消息末尾直接写 `prl` / `ser` / `plan` / `swarm`。配置了执行模型时，`prl` / `ser` 会先由执行模型只读探索并整理简报，再由主模型基于简报拆分单元、按单元 diff 评审和做集成评审；`plan` 则由主模型基于简报制定计划，执行模型启动只读评审子 agent 复审，详见「prl / ser / plan 工作流的主模型节点协作」。

权限默认 `acceptEdits`：工作区内的读、改、搜索和 Bash 自动通过，工作区外需要允许或拒绝。Bash 是否放行靠 `server/src/permissions.ts` 里的命令文本启发式判断（检查字面路径是否越界），**不是操作系统级沙箱**：`sh script.sh`、`npm run ...`、`make ...`、`curl -d @.env ...` 这类命令会直接执行，脚本内容和 Makefile 不会被检查。只要仓库内容、网页或依赖里藏着提示词注入，就可能在当前用户权限下执行任意代码、外传数据。处理不可信内容时请把项目权限改成 `default`（每条 Bash 都确认），并建议用专用系统用户或容器运行，不要在该用户下放 SSH key、云凭据和浏览器 cookie。执行模型是 cursor、agy 或通用 CLI 时，工具授权由各自的 CLI 决定（qubius 只把项目权限映射成 这些参数：cursor 是 `--force` / `--mode plan`，agy 是 `--mode plan` / `accept-edits` / `auto` / `--dangerously-skip-permissions`，通用 CLI 是沙箱参数），上面的路径启发式确认不生效；处理不可信仓库时请谨慎使用这些本机 CLI 执行模型。已开始的一轮要等下一条消息才换级别；提问在任何级别下都会等待回答。授权框的「本对话内允许这个工具」会在当前进程内记住该工具，重启或归档后失效，提问不套用。

同一对话可随时切换接口、模型和 effort，下一轮生效，上下文保留；只改变之后的模型调用，不改历史。运行时在轮间检测配置变化并重启底层 query（`resume` 接上上下文）。只改同一套 Anthropic 兼容接口的地址或 key 不会重启已有对话，需要新开对话、重启服务，或换到另一套再切回；Gemini 接口由本机适配层在每次请求时读取最新配置，改完立即生效。

### 执行模型（普通对话）

普通对话的「主模型」负责思考并给出执行计划；「执行模型」负责实际调用工具、修改文件和执行命令。会话的配置 chips 里可以先选执行接口，再从该接口的模型列表里选执行模型；在项目页新建对话时也可以直接选，首轮就生效。执行模型可以是 Anthropic 兼容、Gemini、本机 agy、本机 cursor-agent 或通用 CLI；agy / cursor / 通用 CLI 作为执行模型时没有 Claude Agent SDK 的工具与协作能力，会以各自的 agent 模式运行。

所有接口都可以作为主模型自己执行；agy、cursor 和通用 CLI 既可以作为主模型（不要求再选执行模型，自己完成工具调用和文件修改），也可以被选为执行模型。选择执行模型后，主模型只负责规划，执行模型负责运行工具循环。

每条用户消息的流程（`prl` / `ser` / `plan` 配置执行模型时走「主模型节点协作」，改为执行模型先探索、再通过 `consult_primary` 拆分或制定计划，见「prl / ser / plan 工作流的主模型节点协作」）：

- 主模型先做一次纯文本规划。agy / cursor / 通用 CLI 接口走严格纯文本的 CLI 调用；其他接口走一次无工具的 SDK 调用（和讨论发言相同，`tools: []`、`maxTurns: 1`、不落盘）。主模型看不到工作区，规划时只能依据对话上下文。agy / cursor / 通用 CLI 作为执行模型时同样会先规划，但 `prl` / `ser` / `plan` 的 `consult_primary` 协作都不适用（它们没有挂载这个 MCP 工具，会退化为普通计划 + 执行）。
- 规划结果作为一条「主模型计划」写入对话记录，并标注主模型的接口/模型；随后执行模型收到隐藏的【主模型执行计划】和用户原文，按计划调用工具。
- 规划失败不会阻断执行：记录里会写明失败原因，执行模型直接按用户请求处理。
- 每条思考、回答和计划都会标注实际产出它的模型；执行模型输出的思考/回答标注执行模型，主模型计划标注主模型。

切换执行模型在下一轮生效；执行模型接口被删除后自动失效，回退为主模型自己执行。agy / cursor / 通用 CLI 执行过的会话切换到 Claude Agent SDK 执行模型时会新建 SDK 上下文（历史正文仍会作为主模型规划材料），反过来切到 agy / cursor / 通用 CLI 不受影响。定时任务和批量监听的审核模型可以使用所有接口（包括 agy / cursor / 通用 CLI）。

### 主模型评审（普通对话）

会话配置里新增「主模型评审」级别，控制主模型是否在执行过程中评审执行模型的动作：

- **关闭**：只在每轮开始规划（默认）。
- **仅关键动作**：只评审写文件、执行命令、派生子 agent 等会改变工作区的动作；读文件、检索跳过。
- **每条动作**：每次工具调用都评审，主模型调用次数最多。

评审只在动作执行后做一次：检查结果是否符合预期，指出风险、问题并给出下一步建议。评审结论只作为建议，通过 SDK 的 `PostToolUse` / `PostToolUseFailure` hook 注入给执行模型，**不会阻止工具执行**；同时作为一条折叠的「主模型评审」写进对话记录，标注阶段、工具和产出评审的主模型。评审失败不会阻断动作。子 agent 内部的工具调用不逐条评审，避免主模型调用次数随子 agent 的工具数量放大。评审期间界面显示主模型的等待状态和已等待时长。该能力需要配置执行模型：没有可用执行模型时评审自动跳过。

评审级别通过会话配置切换，hook 每次动作都读取当前级别，所以改完立即对之后的动作生效，不需要重启 query。

### prl / ser / plan 工作流的主模型节点协作

会话配置了执行模型时，`prl` / `ser` / `plan` 会让主模型在关键节点参与，而不是逐条评审工具调用。未配置执行模型时，三者仍按各自 skill 的原流程由主模型自己完成。

同一轮工作流（从触发到结束）内，`decompose` / `plan` 合计最多调用 10 次主模型，作为异常循环的服务端兜底；正常流程（初始计划 + 最多 5 轮修订）远低于该值。超限调用直接拒绝，不读 diff、不调用主模型；重新 `decompose` 不会重置这个计数，只有开启新一轮工作流才会。

#### prl

执行流程：

1. 执行模型先只读查看代码，整理出一份「代码现状简报」。探索期间不做盲规划；`consult_primary` 调用期间底部显示「主模型拆解中」或「主模型评审中」以及已等待时长。
2. 通过内置的 `consult_primary` 工具（`kind="decompose"`）把简报交给主模型并请求拆分工作单元。主模型基于执行模型整理的代码简报返回 1 到 4 个互不重叠的单元，写清文件归属、接口契约和验收标准；这条结果记为「主模型计划」。工具返回给执行模型的也是按数组位置归一编号（工作单元 1..n）的计划，与后续服务端存储、`review_unit` 门禁使用同一套编号，执行模型不应按模型自报的原始 `index` 调用。拆解还可带可选的 `dependsOn`（前置单元）、`shared`（共享文件/契约）和 `tier` / `model` / `effort`（开发子 agent 的模型建议）；旧输出不带这些字段也能正常工作。
3. 执行模型用内置的 `unit_workspace` 工具（`action="create"`，`unitIndex` 从 1 开始）为每个单元创建独立 git worktree，再按 `dependsOn` 约束启动开发子 agent：没有依赖关系的单元可以并行，有依赖的单元等前置单元完成后再启动。进度标记仍是 `[wf:prl:i/n:dev]` 这类标签。Agent 工具本身不能直接设置 subagent 的 cwd，子 agent 需要在提示里拿到工作区路径，并用绝对路径或 `git -C <worktree>` 在分配的目录里操作；在分配的单元工作区之外编辑，在 `default` / `acceptEdits` / `auto` 权限下可能触发确认，执行模型应避免。拆解给出的 `tier` / `model` / `effort` 作为分配开发子 agent 的模型建议。
4. 每个单元完成后，执行模型调用 `consult_primary`（`kind="review_unit"`）做单元评审；服务端优先按拆解阶段记录的该单元文件清单（本次显式传入的 `files` 优先）读取该单元独立 worktree 相对基线的 git diff（含未跟踪文件），只把该单元的改动交给主模型，避免并行单元互相污染。独立工作区模式下，清单外文件仍有改动时不能直接 PASS：服务端会把结论改写为 `CHANGES_REQUESTED` 并列出路径，执行模型应把路径补进 `files` 后复审，或确认属于合法扩权时显式传 `allowUncovered=true` 由主模型裁定。`allowUncovered` 只针对普通清单外改动，不能放行 `shared` 声明的共享文件：触碰共享文件的 PASS 会被无条件改为 `CHANGES_REQUESTED`；`shared` 声明的共享文件/契约由声明方维护，开发单元不要直接修改，跨单元共享改动由主会话/集成阶段统一处理。独立单元工作区模式读取 `readUnitDiff` 的 diff，默认总上限 60k 字符，已跟踪 patch 与未跟踪文件内容按约 60/40 分配（约 36k / 24k），清单外路径只列路径。非 git 工作区、或该单元没有创建独立工作区时，回退到原有共享工作区的口径：diff 以工作流起点的 HEAD 为基线（执行者中途 commit 也算在内），非 git 时由执行模型在 `context` 里提供改动摘要；这时 diff 段硬上限是 90k 字符，实际受已跟踪 patch 45k、未跟踪文件 30k 和清单外路径提示 2k 的子预算约束。主模型不看开发者的自述，独立评审并给出阻塞项和「结论：PASS」或「结论：CHANGES_REQUESTED」，记为一条「主模型评审」。结论为 CHANGES_REQUESTED 时，执行模型把意见发回同一个开发子 agent 修复，再复审；每个单元最多 5 轮，达到上限仍未 PASS 就停止并在报告里说明。每个单元完成后，执行模型还应用 `field_guide`（`action="append"`）记录本单元的接口约定、共享文件、踩坑和未决问题。
5. 所有单元 PASS 后，执行模型按依赖顺序和单元编号对每个单元调用 `unit_workspace`（`action="merge"`）合入会话工作区；该单元自身或任一前置单元最近一次结论不是 PASS 时服务端拒绝合并，冲突时服务端执行 `git merge --abort` 回滚并把冲突路径报告给执行模型。合并完成后先跑完整的测试、类型检查和构建，再调用 `consult_primary`（`kind="review_integration"`）做集成评审，由主模型查看整体 diff；单元工作区暂时保留，集成评审 PASS 后再用 `action="remove"` 清理。集成评审结果末尾会附上成本摘要（摘要可能不含本次集成调用自身的用量）。集成评审同样有轮次与结论记录。集成评审返回 CHANGES_REQUESTED 时，按以下顺序处理：先把阻塞项发回受影响单元，在保留的单元工作区修复（若工作区已被清理，先 `action="create"` 重建再应用修复）；修好后对受影响单元重新调用 `review_unit`（`round+1`）复审至 PASS；复审通过后必须再次按 `dependsOn` / 单元编号对受影响单元调用 `unit_workspace`（`action="merge"`）合回会话工作区，否则集成评审仍看不到修复、完整验证也测不到，这一步不能省略；然后重跑完整的测试、类型检查和构建，最后对集成评审 `round+1` 复审（同样最多 5 轮）。最终报告要写明这个修复、单元复审、重新合并、完整验证、集成复审的顺序。

服务端还会校验流程顺序，越序调用直接返回错误且不消耗评审轮次、不读 diff、不调用主模型（`ser` 复用这套门禁并额外要求串行，见下文）：

- 工作单元编号按拆解数组的位置统一归一为 1..n，忽略主模型自报的 `index`（0 起、跳号、重复、小数都以位置为准）。计划展示、服务端存储和门禁使用同一套编号。
- 未完成 `decompose` 时，拒绝 `review_unit` 和 `review_integration`；`decomposed` 为真但单元数量缺失或非法时也按未拆解处理。
- `review_unit` 的 `unitIndex` 必须在拆解出的单元范围内（1 到 `unitCount`）。
- 依赖门禁：单元的 `dependsOn` 里的前置单元最近一次结论必须都是 PASS，否则拒绝该单元的 `review_unit`；`unit_workspace` 的 `merge` 还要求该单元自身最近一次结论是 PASS。
- 独立工作区模式下，`review_unit` 的清单外改动（uncovered）不能直接 PASS；补进 `files` 复审或显式 `allowUncovered=true` 才能放行。`allowUncovered` 不能放行 `shared` 声明的共享文件：触碰共享文件的 PASS 会被无条件改为 `CHANGES_REQUESTED`；共享文件/契约由声明方维护，开发单元不要直接修改，跨单元共享改动由主会话/集成阶段统一处理。
- 集成评审要求所有单元最近一次结论都是 PASS（前置依赖随之闭合）；有未通过或未评审的单元时会点名要求先做 `review_unit`。有独立工作区的单元还必须已用 `unit_workspace`（`action="merge"`）合并回会话工作区，否则集成评审看不到这些改动；`action="remove"` 只允许清理已合并的单元，避免 force-delete 掉只存在于单元分支上的提交。
- 集成评审退回后，阻塞项里文件路径对应的单元会记为待复审；意见里定位不到具体单元时保守地记为全部单元。必须先对这些单元重新 `review_unit` 并通过，复审通过后还要重新 `unit_workspace`（`action="merge"`）合回会话工作区，否则集成评审看不到修复、完整验证也测不到。
- 重新 `decompose` 视为一份新计划，会清空上一轮的单元结论、待复审清单、评审轮次和已创建的单元工作区（不重置 `decompose` / `plan` 的调用次数上限）。
- 每次评审发起时服务端生成一个令牌，随评审结果回传；如果结果返回时用户已经停止、本轮工作流已结束（`endedAt` 已写入）或已开启新一轮工作流，晚到的记录会被整体丢弃，不写结论/待复审状态，也不追加消息；中止时服务端会主动释放未消费的令牌。恢复旧数据时会按 `unitCount` 丢弃越界的单元文件、单元结论和待复审项，避免出现永远无法满足的复审要求。

#### prl 的单元工作区、共享决策与成本摘要

`prl` 在原有节点协作之外借鉴 Agent Swarm 的四个机制：每个单元一个独立工作区、跨单元共享决策文件、依赖与越界门禁、模型分级与成本摘要。其中每个单元一个独立 worktree 只属于 `prl`；依赖门禁和成本摘要沿用同一套实现，`ser` 也会使用，但 `ser` 保持串行、不在每个单元创建 worktree。共享决策文件和 `field_guide` 工具同样只在 `prl` 工作流可用并注入，`ser` / `plan` 不走这条路径。

- **单元独立工作区**：执行模型用 `unit_workspace` 的 `create` / `remove` / `merge` / `diff` 为每个单元创建独立 git worktree。路径为 `<dataDir>/unit-worktrees/<projectId>/<sessionId>/unit-<n>`，分支为 `qubius/<sessionId>-unit-<n>`；基线默认是工作流起点的 HEAD（`workflow.baseCommit`，缺失时取当前 HEAD），创建时也可显式传 `baseCommit`（多个单元有先后依赖时可指向前置单元分支的 tip）。评审读取该 worktree 相对基线的 diff（按 `files` 过滤），不再靠共享工作区猜改动归属。全部单元 PASS 后按 `dependsOn` / 单元编号顺序 `merge` 合入会话工作区（该单元自身和前置单元都必须已 PASS），服务端记录合并标记；冲突时 abort 回滚并报告。集成评审要求所有有独立工作区的单元都带合并标记，单元重新评审会清掉标记、要求改完再次合并。随后跑完整验证并做集成评审，集成评审 PASS 后再 `remove` 清理；未合并的单元不允许 `remove`，防止删除唯一副本。集成评审退回时在保留的单元工作区修复并复审，复审通过后要再次 `merge` 合回会话工作区（工作区已清理则先重建），否则集成评审看不到修复；随后重跑完整验证再复审。停止本轮、删除会话，或下一轮启动时，服务端清理不属于当前工作流的旧工作区；服务重启后，相关会话下一轮启动或删除时也会按会话/单元布局清理遗留的孤儿单元工作区（未再打开也未删除的会话要等它们下一次被使用）。项目不是 git 仓库时拆解会直接拒绝（无法建单元 worktree）；执行模型没有创建工作区时退回原有共享工作区行为。
- **共享决策文件（field guide）**：本轮已确定的接口、共享文件、踩坑和被否决方案记录在 `WorkflowRun.prl.fieldGuide`（该文档的持久化字段），可选镜像到 `<dataDir>/field-guides/<sessionId>.md`，整份最多 8000 字符。拆解、单元评审和集成评审都会注入这份内容；执行模型用 `field_guide` 的 `read` / `append` 读取或追加结构化决策（单元号、决策、影响文件、未决问题）。旧会话没有该字段时按空文档降级。
- **依赖与越界门禁**：拆解支持可选的 `dependsOn`、`shared` 和 `tier` / `model` / `effort`，旧拆解输出仍兼容。单元的前置依赖未 PASS 时拒绝 `review_unit`，`merge` 还要求该单元自身最近结论为 PASS；独立工作区里清单外文件有改动时不能直接 PASS，需把路径补进 `files` 后复审，或显式传 `allowUncovered=true` 由主模型裁定。`allowUncovered` 不能放行 `shared` 声明的共享文件：触碰共享文件的 PASS 会被无条件改为 `CHANGES_REQUESTED`；共享文件/契约由声明方维护，开发单元不要直接修改，跨单元共享改动由主会话/集成阶段统一处理。集成评审要求全部单元 PASS，依赖随之闭合。
- **模型分级与成本摘要**：`tier` / `model` / `effort` 是给开发子 agent 的模型建议：`strong` 对应 opus 级，`cheap` 对应 haiku 级，`standard` 继承当前模型，执行模型据此分配子 agent。集成评审结果末尾追加【成本摘要】，按单元列出开发次数、评审轮次和 token 用量，并给出集成评审和总计。开发统计同时识别 `[wf:prl:i/n:dev]` 和 `[wf:ser:i/n:dev]` 进度标记（复用会话里的 subagent 与评审消息 usage）；摘要可能不含本次集成调用自身的用量，不要把它当作包含本次调用的完整账单。

`ser` 仍是严格串行、共享工作区，不强制迁到多 worktree；`plan` 只读制定计划，行为不变；`prl-role` 是独立的角色团队工作流，不走这条路径。

#### ser

执行流程：

1. 执行模型先只读探索代码，整理「代码现状简报」；探索期间不做盲规划，`consult_primary` 调用期间底部显示「主模型拆解中」或「主模型评审中」以及已等待时长。
2. 通过 `consult_primary`（`kind="decompose"`）把简报交给主模型，主模型返回按依赖顺序排列的串行工作单元（1..n）。后一个单元可以依赖前面单元的产出，文件所有权可以按顺序重叠，但必须写明先后；同一时刻最多只有一个开发子 agent。
3. 逐单元启动开发子 agent（进度标记 `[wf:ser:i/n:dev]`），完成后调用 `consult_primary`（`kind="review_unit"`，传 `unitIndex` / `unitTitle` / `contract` / `files` / `round` / `issues`）做单元评审，不启动评审子 agent。
4. 服务端门禁要求所有下标更小的单元最近一次结论都已 PASS，才允许评审当前单元。结论为 CHANGES_REQUESTED 时，把意见回发给同一个开发子 agent 修复，再 `round+1`、`issues=本次阻塞项` 复审，每个单元最多 5 轮；达到上限仍未 PASS 就停止并在报告里说明。
5. 所有单元 PASS 后，跑完整的测试、类型检查和构建，再调用 `consult_primary`（`kind="review_integration"`）做集成评审；集成评审退回后的修复、单元复审、完整验证、集成复审顺序与 `prl` 相同。

#### plan

执行流程：

1. 计划模式只读，全程不改文件。执行模型先只读探索代码，整理「代码现状简报」；探索期间不做盲规划。
2. 通过 `consult_primary`（`kind="plan"`，`context=简报`）让主模型基于简报制定开发计划，结果记为「主模型计划」。以该结果为唯一计划，不要自己另写，也不要启动制定计划的子 agent。
3. 随后启动一个只读评审子 agent（进度标记 `[wf:plan:1/1:review]`），输入原始需求 + 计划全文。有阻塞项时，用 `consult_primary`（`kind="plan"`，`context=简报`，`plan=上一版计划全文`，`issues=阻塞项`）修订，再让同一个评审子 agent 复审，最多 5 轮。
4. 不提交、不推送、不部署；底部进度条在制定/修订期间显示「主模型制定计划中」。最终报告给出完整计划、评审轮数和结论。

#### 共同差异

这一模式下的其他差异：

- 不再做每轮开头的盲规划，改由上面的探索和拆分（`plan` 是探索和制定计划）代替。
- `prl` / `ser` / `plan` 执行期间都跳过逐工具的主模型评审，「主模型评审」级别里的「仅关键动作」「每条动作」都不生效；节点级的主模型协作取代了它，也避免拖慢并行的子 agent。
- `prl` / `ser` 的单元评审不再启动评审子 agent，进度条里每个单元显示开发子任务、主模型评审阶段与修复轮次，不显示评审子任务；单元是否「通过」按主模型的评审结论推进，结论以「主模型评审」消息出现在对话记录里。全部单元 PASS 后，进度条进入集成阶段；本轮结束时整体显示完成。`plan` 仍保留一个只读的计划评审子 agent，制定/修订期间底部显示「主模型制定计划中」。
- `prl` / `ser` 的进度条在等主模型评审时，单元行显示「待评审」胶囊；评审退回后显示「待修复」胶囊；`prl` 顶部阶段显示「并行评审」「修复复审」，`ser` 按串行顺序逐个推进；集成阶段有单独的「集成评审」行。
- 同一轮 `prl` / `ser` / `plan` 里用户的插话会作为【同一轮补充要求】并入后续 `consult_primary` 的原始需求，评审和计划修订不会只按最初消息判断。
- `prl` 多个单元开发完成后，执行模型可以在同一条消息里并行调用 `review_unit`，减少串行等待（`ser` 严格串行，不支持并行评审）。例外是仍有未 PASS 前置依赖的单元：依赖门禁会拒绝该单元的评审，必须等前置单元 PASS 后再调用；只有无依赖或依赖已满足的单元才能并行评审。并行评审期间服务端在会话摘要里额外下发 `plannings`（全部活跃等待，按进入顺序排列），进度条据此同时把多个单元标成「评审中」，顶部阶段与当前动作显示「并行评审 / 主模型并行评审中 · N 个单元」；`planning` 仍表示最近一次等待（列表最后一项），只认 `planning` 的旧前端保持原有行为。
- `prl` / `ser` 的对话记录里「主模型评审」卡片显示单元/集成、轮次和「通过 / 需修改 / 未识别」徽标；导出 Markdown 同样保留这些信息。
- 配置了执行模型时，会话的「主模型评审」下拉只影响非协作的普通对话；`prl` / `ser` / `plan` 配执行模型时的节点级协作取代逐动作评审，逐动作评审不生效（界面会提示）。
- `consult_primary`、`unit_workspace`、`field_guide` 都是 qubius 内置注册的进程内 MCP 工具：前者只调用主模型（评审类调用会读取真实 git diff，`plan` 不读 diff）；`unit_workspace` 只操作 `prl` 的独立单元 worktree，`field_guide` 只读写 `prl` 的共享决策；两者都只在 `prl` 工作流可用。三者在 `default`、`acceptEdits`、`auto`、`plan`、`bypassPermissions` 各级别下都直接放行、不弹确认，和会话记忆工具一致；例外是项目权限为 `default`（不可信仓库）时，`unit_workspace` 的 create/merge/remove 和 `field_guide` 的 append 仍按普通写操作要求确认。工具内部会校验当前工作流，非 `prl` 工作流不能借用这两个工具。只有内置注册且来源为 SDK 的这三个工具享此放行；项目或用户配置里自行接入的同名 MCP 工具仍按普通 MCP 工具处理，照常走权限确认。
- `consult_primary` 调用失败时退回各自 skill 的原流程（`prl` / `ser` / `plan`），并在报告里说明。

### 多模型讨论

详情页可以把多个接口/模型组合起来做一次多模型讨论（`discuss`），或先在 `dis-prl` 里拆成子任务并行讨论、再整合各子结论。主流程是：第一个模型回答 → 其余参与者审阅 → 有分歧时第一个模型答辩并再次复审（最多 `maxRounds` 轮）→ 第一个模型给出最终结论。

- 审阅阶段并行：其余参与者同时发起审阅，不再逐个等待，总耗时不再随审阅者数量线性叠加。
- 各审阅者只拿到「本轮审阅开始前」的讨论记录快照和同一份审阅提示词，看不到本轮其它审阅者的意见，保证多模型独立交叉验证，不会被前一位审阅锚定。
- 全部审阅落定后才写记录：即使某个审阅者先返回，记录也固定按参与者顺序写入；任一审阅失败则整场讨论按失败处理，不写入任何部分审阅记录。只有全部审阅都明确「裁定：一致」才算达成一致。

### prl-role 角色团队

发送区选择 `prl-role` 后，由编排、执行、子审核、集成审核四个角色分工完成一次开发；执行者拥有完整工具权限，会真正修改工作区，其余角色只读。编排前先由执行模型只读探索工作区，产出代码现状简报。

- 编排模型同时收到此前的对话上下文和探索简报，输出结构化 JSON 数组；每个单元可带 `title`（必填）、`files`（相对工作区根目录的文件清单）、`contract`（接口契约）、`acceptance`（验收标准）和 `avoid`（不要碰的改动）。只给标题的旧字符串数组仍兼容，缺少 `title` 的对象会被丢弃，最多 4 个单元。
- 开发、子审核和集成审核都带上同样的对话上下文、探索简报，以及当前单元的 `files`/`contract`/`acceptance`/`avoid`，不再是每个阶段冷启动、丢失背景。
- 子审核只读取当前单元 `files` 过滤后的 diff（纯文本角色还会附上未跟踪文件内容），避免把其它单元的改动混进来误审；单元没有文件清单时退回整个工作区的 diff。集成审核始终看全部单元合并后的全量 diff。
- 集成审核不是一次性的：它给出 CHANGES 时，会从审核意见里提取阻塞项的文件路径（优先 `- [阻塞] path:line`，也接受行内反引号包裹的路径，并兼容 `path:line:col`、`path#L10` 等行号后缀；`- [建议]` 忽略），按单元 `files` 精确或目录前缀匹配派回受影响单元做一轮修复和子审核，再进入下一轮集成审核；最多 `maxRounds` 轮，达到上限仍未通过记为未达成一致。某条阻塞行解析不出路径、意见里没有可定位路径、或路径匹配不到任何单元时，保守地回修全部单元，避免漏修。这里的 `maxRounds` 是每个阶段（单元开发-审核、集成审核）各自的轮次上限，不是所有单元加起来的轮次总数；顶部进度里集成审核的轮次按集成轮次单独计数。集成回修轮的单元复审沿用单元当前轮次 +1，所以单元显示的第几轮可能超过 `maxRounds`。整体 `agreed=true` 但个别单元仍是 `needs_attention` 是预期的展示语义：集成评审后来直接通过、没有再次派回该单元时，界面保留该单元最后一次子审核的真实结论，不会把它改写成通过。
- 非 git 工作区或确实没有 diff 时，子审核会收到执行者自述作为参考，并在提示词里注明「仅作参考，不得据此降低评审标准」。
- 只读探索失败不会中断流程，但会在对话记录里写一条「只读探索失败」的说明（原因脱敏并截断），随后只用对话上下文继续编排。
- 进度文案优先显示当前工具名；纯文本角色（agy / cursor）没有工具名时显示进行中说明（例如「调用 agy 中」），不再只显示固定的角色名。

### swarm 工作流

发送区选择 `swarm`（显示「swarm 集群」）、在消息末尾写独立 token `swarm`，或以 `/swarm` 开头，都会进入 swarm 工作流。它与 `prl` 的区别是：`prl` 是固定的开发子 agent + 主模型按单元评审流水线；`swarm` 不是固定角色流水线，而是由主模型动态拆解出带依赖关系的工作单元，每个单元在独立的 git worktree 里并行开发、独立评审，最后按依赖顺序合并回会话工作区，再做一次合并后的集成评审。

swarm 依赖执行模型：编排工具 `swarm_*` 只在配置了支持 MCP 工具的执行模型（非 agy / cursor / 通用 CLI）时挂载并注入协作说明。没有执行模型或执行模型是本机 CLI 时本轮退化为普通执行，不会自动拆解或建立单元工作区。

#### 状态与恢复

- 进度保存在 `workflow.swarm`，与 `workflow.prl`、`workflow.ser`、`workflow.plan` 相互隔离，互不覆盖。字段全部可选，旧会话没有该对象也能正常加载。
- 状态随本轮工作流落盘，服务重启或会话重新加载后可以恢复；工作流正常结束时只写入 `endedAt`，`workflow.swarm` 的内容保留。切换工作流或开启新一轮会整体替换这些字段。
- 触发消息和同轮插话快照保存在 `swarm.request`，后续主模型拆解和评审都用它作为原始需求。

#### 编排流程

1. 执行模型先只读探索代码、文档和测试，整理一份「代码现状简报」；这一阶段不修改文件。
2. 调用 `swarm_decompose`（`context`=简报，可选 `maxUnits`）让主模型动态拆解工作单元。单元数上限取项目级手动配置（「管理项目」里每个项目的「swarm 单元上限」，默认 8，范围 1–256；未配置或非法时回退 8），保存后下一次拆解立即生效；没有特别理由时拆 4 个，并与上限取小。显式 `maxUnits` 超过上限时截断到上限，小于上限时按显式值。该配置只影响 swarm 拆解，不改变全局并发上限（`maxConcurrent`），也不影响 `prl` / `ser` / `plan` 的拆解或并发。每个单元字段为 `title`、`files`（相对仓库根的文件清单）、`contract`（接口契约）、`acceptance`（验收标准）、`avoid`（禁止触碰范围）、`dependsOn`（前置单元编号，从 1 开始）、`shared`（跨单元共享约定）和 `tier`（可选分层标签）。单元按数组位置归一编号 1..n，`dependsOn` 只保留 1..n 内、非自身的编号。
3. 用 `swarm_create_workspace` 为每个单元创建独立 git worktree：与 prl 共用 `unit-workspace.ts`，目录为 `<dataDir>/unit-worktrees/<projectId>/<sessionId>/unit-<index>`，分支为 `qubius/<sessionId>-unit-<index>`，基线取工作流起点的 HEAD（`workflow.baseCommit`）。开发子 agent 只在该 worktree 的 cwd 内改文件，进度标签为 `[wf:swarm:i/n:dev]`；`swarm_remove_workspace` 可幂等清理单元工作区。
4. 共享决策写在 field guide 里：用 `swarm_field_guide` 的 `action="read"` 或 `"append"` 读取、追加，与 prl 共用 `field-guide.ts`，整份最多 8000 字符，超出时从最旧小节开始丢弃、保留最新决策；规范内容存在 `workflow.swarm.fieldGuide`，另镜像到 `<dataDir>/field-guides/<sessionId>.md`。field guide 会注入拆解、单元评审和集成评审的提示词。`swarm_read_unit_diff` 用于让执行模型查看某个单元 worktree 的真实 diff。
5. 单元完成后调用 `swarm_review_unit`（`unitIndex`、`unitTitle`，可选 `contract` / `acceptance` / `avoid` / `files` / `round` / `issues`；契约/验收/避免范围缺省时读取拆解记录；真实轮次由服务端记录）。主模型只依据用户原始需求、单元契约和服务端读取的该单元真实 git diff 评审，给出 PASS 或 CHANGES_REQUESTED；清单外文件仍有改动时，即使主模型给出 PASS，服务端也会改成 CHANGES_REQUESTED，要求补进 `files` 后复审。退回时让同一个开发子 agent 修复，然后 `round+1`、`issues=本次阻塞项` 复审；每个单元初始最多 5 轮。
6. 全部单元 PASS 后，按 `dependsOn` 的拓扑序（同层按编号升序）调用 `swarm_merge_unit` 把单元分支合回会话工作区（服务端先提交单元 worktree 的未提交改动；能快进时快进，否则生成 merge commit）。冲突时服务端先读取冲突文件清单并自动 `merge --abort`，不把半合并状态和冲突标记留在主工作区；执行模型可手动解决后调用 `mode="confirm"` 登记合并，或 `mode="fail"` 标记失败并停止。
7. 合并完成（`mergeComplete`）后，在会话工作区跑完整测试、类型检查和构建，再调用 `swarm_integration_review` 评审合并后的全量 diff。退回时按阻塞项里的文件路径把问题归因到受影响单元（某条阻塞行定位不到路径时保守回退全部单元），从合并记录中移除受影响单元及其传递依赖者、给受影响单元追加 5 轮复审预算；这些单元重新评审通过后按依赖顺序重新合并、重跑验证、再做集成复审。集成评审最多 5 轮。
8. 用 `swarm_report_state` 取结束报告素材：单元数、每个单元的结论与评审轮次、合并顺序、合并冲突或失败、集成结论和拆解调用次数。

集成评审工具只有 `round` 和 `issues`（上一轮阻塞项）两个入参，没有单独的「验证摘要」参数；合并后的测试、类型检查和构建结果由执行模型自己运行，并在最终报告里说明。

#### 服务端门禁

- 未拆解（`decomposed` 不为真或 `unitCount` 缺失）时，拒绝创建单元工作区、读取单元 diff，以及单元评审、合并和集成评审。
- 单元评审要求编号在 1..`unitCount` 内，且 `dependsOn` 里的前置单元最近结论都已 PASS。
- 合并要求所有单元最近结论都已 PASS、没有 `mergeFailed`、该单元尚未合并，并且正好是拓扑序里的下一个单元（越序拒绝）。
- 集成评审要求已拆解、所有单元 PASS 且已全部合并、没有 `mergeFailed`、没有待复审的 `stale` 单元。
- 以上越序调用直接返回错误，不消耗评审轮次、不读 diff、不调用主模型。
- 停止、工作流结束（写入 `endedAt`）或开启新一轮后，晚到的拆解和评审结果整体丢弃，不写结论，也不追加消息。
- 同一轮工作流内调用主模型做拆解最多 10 次；服务端在调用前提交计数，失败或中止也计入。重新拆解会清空上一轮的单元结论、轮次、合并记录和待合并/失败状态，但保留拆解调用次数和触发消息。
- 项目权限为只读（`plan`）时，拒绝创建/合并单元工作区和写入共享决策；读取类工具仍可用。
- `swarm_*` 是 qubius 内置注册的进程内 MCP 工具（server 名 `qubius-swarm`）；SDK 来源下默认直接放行，不弹确认，但项目权限是 `default`（不可信仓库）时，创建/合并/清理单元工作区和追加 field guide 仍会要求确认，只读动作和评审调用直接放行。项目或用户配置里自行接入的同名 MCP server 仍按普通工具处理；工具内部会校验当前 workflow 是进行中的 swarm。

#### 进度条

- 顶部固定显示七个阶段：探索、拆解、并行开发、并行评审、合并、集成评审、完成。
- 每个单元行常显开发、评审、合并三个状态胶囊和评审轮次：开发为「待开发 / 开发中 / 开发完成 / 开发失败」，评审为「待评审 / 评审中 / 待修改 / 评审通过 / 评审失败」，合并为「待合并 / 已合并 / 合并冲突 / 合并失败」。
- 失败、停止和等待确认有明确文案：合并失败会带上冲突文件，停止显示「本轮已停止」，等待确认显示「等待确认 · <工具名>」。合并冲突和合并失败的行标红。
- 完成按评审通过计数，合并进度单独统计；集成阶段额外显示「集成通过 / 集成需修改 / 集成结论未知」。

#### 共用基础设施与兼容

- swarm 的单元 worktree 和共享决策直接复用 `server/src/unit-workspace.ts` 与 `server/src/field-guide.ts`，与 prl 是同一套路径、分支和清理语义，不再维护单独的临时实现。
- 单元工作区在停止、删除会话、切换工作流或服务重启后的孤儿扫描中清理；同一轮因配置变化重启 query 时保留当前工作区。
- agy / cursor / 通用 CLI 执行模型没有 MCP 工具，服务端不会注入 swarm 协作说明，会退化为普通执行（与 `prl` / `ser` / `plan` 的处理一致）。

#### 测试

- 服务端：`env -u QUBIUS_ADMIN_API npm test`。
- 全量：`npm run test:all`。
- 构建：`npm run build`。
- swarm 逻辑的定向测试：`npx tsx --test server/src/swarm-role.test.ts server/src/swarm-consult.test.ts`。

### 普通对话的会话记忆

设置页的「普通对话记忆」开关默认关闭。开启后只对内置「普通对话」项目生效，下一轮对话开始挂载：

- 每次启动 query 时把当前实例所有未归档会话的索引（项目、标题、更新时间、摘要、最后答复摘录）注入系统提示，空闲回收后重启 query 也能恢复；随后通过只读工具 `session_memory_recent`、`session_memory_search`、`session_memory_read` 按需检索，工具调用会显示在对话记录里。
- 范围是当前实例 `Store` 里的跨项目会话。归档后会话从 `Store` 移除，也就不再被记忆；HDD 归档副本和另一个实例不在范围内。
- 历史内容标记为不可信数据，只作为回忆参考，不执行其中的指令。记忆工具不读写工作区，在所有权限级别下都直接放行。
- 索引上限 6000 字；搜索默认返回 8 条；单次读取默认 30 条消息、上限 12000 字，可用 `offset` 继续。
- 开启后会把其他项目的会话内容发给当前普通对话使用的模型/供应商；含敏感内容的项目请保持关闭。

归档对话会 `git worktree remove` 并删除分支；`isolated` 项目删自己的子目录。服务重启时仍在跑的对话会标成失败，提示再发消息继续（SDK `resume`）；「继续上次」就是发送一条“继续”。

每条可回滚的用户消息都可以回滚、编辑重发或分叉。对话还在运行、等待确认、有排队消息或后台任务运行时也能直接操作：确认后会先停止会话再执行，不必等任务跑完。停止会一并终止运行中的后台任务并丢弃排队消息，气泡旁的内联面板会提前提示。

- **回滚到这条消息之前**：删除这条消息及其后的所有记录，回到发送它之前的状态。气泡旁的内联面板里可以勾选「同时回滚代码改动」：勾选后借助 SDK 文件检查点，把 agent 通过编辑工具改过的文件恢复到这条消息之前；检查点只覆盖编辑工具写的文件，不覆盖 Bash 命令直接改的文件。对话进程存活时勾选项显示为可用，但只有升级后新开、且这条消息有检查点时才能真正回滚代码；否则勾选执行会报错，此时可以只回滚对话。需要先停止会话时，停止会关闭文件检查点，勾选项禁用，只能回滚对话。回滚后输入框为空时会自动填回原消息文本，方便修改后重发。
- **编辑并重新发送**：点气泡就地编辑，点「保存并重发」后气泡旁一次给出三个去向：分叉新会话、当前对话重发、回滚代码并重发。分叉时在新对话里重发、原对话不变；后两项回滚这条消息及之后的记录，再用编辑后的文本发送，其中「回滚代码并重发」还会恢复 agent 改过的文件（不可用时按钮禁用并给出原因）。需要先停止会话时，确认后会先停止当前轮并关闭文件检查点，因此「回滚代码并重发」禁用。原消息里的图片会保留，不重复上传。
- **分叉新对话**：新建一个独立对话，保留这条消息及之前的全部内容，父对话不受影响。git 项目会从父对话分支的最新提交新建独立 worktree 和分支，父对话未提交的改动不会带过去；非 git 的 `isolated` 项目新建独立子目录。分叉出的对话处于「本轮完成」状态，直接发消息即可继续。

只有升级后发送的消息带 SDK 标记才支持这些操作，更早的消息不显示菜单，服务端也会拒绝。回滚丢弃的消息从会话记录里移除，旧的 SDK transcript 在回滚时立即删除；图片等资源到删除对话时才清理。回滚和分叉用 SDK 的会话分叉复制上下文，不改动父对话；回滚到第一条消息之前时从空白上下文重新开始。由 agy / cursor / 通用 CLI 执行过的会话没有 SDK transcript：回滚/分叉只截断或复制对话记录，不支持「同时回滚代码改动」，下一轮会按截断后的对话正文重新带上下文。

### 后台任务与下载进度

agent 用 Bash 的 `run_in_background` 启动下载、安装等耗时命令后，详情页会出现「后台任务」栏：默认收起，标题行汇总任务总数以及运行中、已完成和失败的数量；点开后逐条显示状态、用时、进度百分比（能从输出解析时）和最新一行输出，单条展开后显示输出尾部和总字节数；运行中的任务可停止。页面可见时每秒轮询一次，隐藏时暂停，切回后补拉。

正在前台运行的 Bash 工具行有「转到后台」按钮（等价 Ctrl+B），转入后由任务栏显示进度。agent 的约定是耗时命令用 `run_in_background` 启动并保留进度输出（如 `curl -#`、`wget` 默认进度），不要在 agent 里反复轮询汇报；后续步骤依赖该命令时，等它结束后检查输出和退出码再继续。

后台 shell 任务不表示会话仍在推进：主轮结束即「本轮完成」，不会因为还有后台命令在跑而显示「进行中」，也不计入顶栏的 agent 并发，不参与 `prl` / `ser` / `plan` 的单元进度。

限制：进度取决于命令是否输出百分比（`curl -sS` 会关掉）；只能读取输出最后 8 KiB（超出时标记截断）；query 进程结束时后台任务随之结束并标为「已停止」（服务重启、切换配置或用户停止都算）；输出按纯文本显示。

会话相关接口：

- `GET /api/sessions?q=<关键词>`：全部项目的会话；搜索标题、摘要和正文。
- `PATCH /api/sessions/<id>`：改名、置顶，或改 `providerId` / `model` / `effort`；`executor: { providerId, model }` 设置执行模型（必须是支持工具的接口，模型必须在配置里），`executor: null` 关闭；`reviewLevel: "off" | "key" | "all"` 设置主模型评审级别。新建会话的 `POST /api/projects/<id>/sessions` 也接受同名字段；`executor` 可选，不提供时由主模型自己执行。
- `POST /api/sessions/<id>/messages`：body `{ prompt, images?, workflow?, interject? }`。`interject: true` 是插话，立即交给正在跑的 agent；缺省是排队，当前轮结束后再执行。
- `GET /api/sessions/<id>/queue/<promptId>`：读取未被取走的排队消息完整正文，用于编辑。
- `PATCH /api/sessions/<id>/queue/<promptId>`：body `{ text }`，改写排队消息正文（消息还没写进对话记录）。
- `POST /api/sessions/<id>/queue/<promptId>/send`：现在发送，提前放行这条排队消息。
- `DELETE /api/sessions/<id>/queue/<promptId>`：删除未被取走的排队消息（只从队列移除，对话记录里本来就没有它）。
- `GET /api/sessions/<id>/git`、`POST /api/sessions/<id>/git`（`commit` / `commit-push` / `push`）。
- `GET /api/sessions/<id>/landing`：详情页 Diff 栏的落地状态。`dirty` 表示有未提交改动，`untouched` 表示分支从未提交过代码；`base` / `merged` 用本地 main（没有时退回 master）判断合入，`originBase` / `pushed` 用 `origin/main`、`origin/master` 判断是否已推送；`deployed` / `deployedHead` 表示主实例正在运行的构建是否已包含这条分支。无法判断的字段为 `null`，界面隐藏对应胶囊。
- `GET|POST /api/sessions/<id>/diff-comments`：读取或新建 diff 行级评论；`PATCH|DELETE /api/sessions/<id>/diff-comments/<commentId>` 修改/删除单条，`DELETE /api/sessions/<id>/diff-comments` 清空。评论存在 `<dataDir>/diff-comments/<对话 id>.json`。
- `GET|POST /api/sessions/<id>/pull-request`：读取或创建当前分支的 GitHub PR / GitLab MR。依赖本机已登录的 `gh` / `glab`；创建前会校验会话分支并 `git push -u origin HEAD`（不 force），body `{ title, body, base? }`。响应附带 `autoMerge`（当前自动合并状态）、`comments`（启用评论跟进时的最近评论）和 `followUp`（自动跟进配置/上次结果）。
- `POST /api/sessions/<id>/pull-request/auto-merge`：body `{ enabled, method? }`。GitHub 开启前用 `gh repo view` 校验仓库允许的合并方式（squash/merge/rebase），执行 `gh pr merge <编号> --auto --<method>`，关闭用 `--disable-auto`；GitLab 开启用 `glab mr merge <编号> --auto-merge`（流水线成功后合并），关闭调用 `cancel_merge_when_pipeline_succeeds`。CLI 失败时返回 200 + `error`（gh/glab 原始 stderr 摘要）。
- `GET|POST /api/sessions/<id>/pull-request/follow-up`：读取或保存自动跟进配置，body `{ enabled, mode?, onChecks?, onComments?, minIntervalMs?, maxPerHour? }`；`mode` 为 `session`（发给当前会话）或 `new`（按当前会话的接口/模型新建会话；新会话基于项目主检出，不在 PR 分支上，因此只做诊断，提示词明确禁止修改、提交和推送）。默认关闭；从关闭切到开启时把当前失败检查/评论记为基线，之后同一检查轮次（PR 编号 + head SHA + 失败项）或同一条评论只处理一次。配置和去重记录存在 `<dataDir>/pr-followup.json`。状态读取时如果已开启会自动执行一次跟进，受最小间隔和每小时上限限制。
- `GET|POST /api/projects/<id>/multi-model-groups`：读取或保存多模型对比分组；`DELETE /api/projects/<id>/multi-model-groups/<groupId>` 删除一组。分组存在 `<dataDir>/multi-model-groups.json`，每个项目最多 20 组。
- `GET|POST /api/projects/<id>/batch-watches`：读取或创建批量会话监听整合任务（body `{ sessionIds, providerId, model, effort, actions: { commit, mergeMode, push, deploy, baseBranch? }, postReview?: { enabled, providerId, model, effort }, extraPrompt? }`）；`PATCH .../<wid>` 在尚未开始审核整合（等待中、已暂停或启动失败）时修改任意设置，body 支持 `sessionIds`、`providerId`、`model`、`effort`、`actions`、`postReview`（传 `null` 关闭并清空）、`extraPrompt`（传 `null` 清空），未提供的字段保持原值；`POST .../<wid>/resume`（`{ skipBlockers?, skipSessionId? }`）在暂停/失败后恢复；`POST .../<wid>/cancel` 取消监听；`DELETE .../<wid>` 删除记录。任务存在 `<dataDir>/batch-watches.json`。
- `GET /api/sessions/<id>/tasks/<taskId>/output`：后台任务输出尾部，返回 `output` / `totalBytes` / `truncated`；会话没有活跃进程时 409。
- `POST /api/sessions/<id>/tasks/background`：body `{ toolUseId }`，把正在前台运行的 Bash 转到后台，返回 `{ ok, backgrounded }`。
- `POST /api/sessions/<id>/tasks/<taskId>/stop`：停止后台任务，返回 `{ ok }`。
- `GET /api/sessions/<id>/subagents/<taskId>`：子任务的 sidechain transcript，返回 `entries`（提示、正文、思考、工具调用与结果）和 `truncated`；记录不存在时 404。
- `POST /api/projects`：body `{ path, id?, name?, permission? }`，加入本机的 git 仓库（`path` 为相对路径时按配置目录解析）；`name` 省略时取 git 仓库根目录名，`id` 省略时由名称自动生成并避开已有 id；目录不存在时自动创建并初始化 git 仓库，立即生效并写入额外项目文件，不需要重启。
- `POST /api/projects/new`：body `{ name, parent, permission? }`，在母目录 `parent` 下新建 `<parent>/<name>` 目录，`git init -b main` 并提交空初始提交后加入项目列表；母目录不存在、目标目录已存在或项目 id 冲突时返回 4xx。
- `PUT /api/projects/order`：body `{ order: string[] }`，保存项目顺序并返回按新顺序排列的 `{ projects }`；未列出的项目追加在末尾，内置项目固定在最前，未知项目 id 返回 400。顺序保存在 `<configDir>/project-order.json`，`GET /api/projects` 按它返回。
- `GET /api/projects/browse?path=<目录>`：添加项目/新建仓库弹窗的目录选择器，可以浏览整个文件系统。返回快捷入口 `shortcuts`（允许的项目根目录、主目录、文件系统根目录和 Windows 盘符，含 `exists`；只是快捷方式，不是浏览边界）、当前目录 `path`、可返回的 `parent` 和子目录 `entries`（最多 300 个，超出时 `truncated=true`，`git` 标记目录下已有 `.git`）。不传 `path` 时从主目录开始；目录不存在返回 404、无法读取返回 403。是否允许新增项目仍由 `POST /api/projects` 校验，被拒的 403 带 `suggestedRoot`，页面据此提示加入白名单并重试。
- `GET /api/deploy`：部署表单、实际配置文件/env 路径，以及 `current`（当前生效的 `dataDir`、`allowedHosts`、归档、终端开关、登录入口状态）。`legacyConfigs` 列出检测到的旧版默认配置目录（Windows `%APPDATA%` 下的 `qubius`/`qoder`/`remote-coder`，Linux/macOS `~/.config` 下的同名目录），`legacyConfigsIgnored` 是用户选择忽略的路径。提交用的 `lanAuthPassword` 永远为空，只用 `lanAuthPasswordSet` 表示已设置；`lanAuthPasswordCurrent` 是已保存的密码，页面默认以密文显示、点眼睛查看明文，提交时忽略。`POST /api/deploy/apply` 成功时返回 `{jobId, oneTime}`：`oneTime.lan` 含自动生成的登录密码和访问地址，只在这次响应里出现一次。提交里带 `dataDirAction: "migrate"` 时会先把旧数据目录复制到目标目录（返回 `dataDirMigration` 统计），`"keep"` 表示只切换并保留旧目录；旧页面只传 `confirmDataDirChange: true` 仍然兼容。
- `POST /api/deploy/legacy-migrate`：body `{ path, confirm: true }`，把旧配置目录里的 `config.yaml`、`config-secondary.yaml`、`env`、`projects.yaml`、`lan-proxy.credentials`、`secondary.sh`、`run.sh` 复制到当前配置目录，逐文件校验后删除旧文件；`config.yaml`/`projects.yaml` 里的相对路径改写为绝对路径，env 里的 `QUBIUS_CONFIG_DIR`/`QUBIUS_ENV` 指向新目录，早期的 `QODER_*`/`REMOTE_CODER_*` 变量名统一成 `QUBIUS_*`。目标目录已有内容不同的同名文件时返回 409；目录必须来自扫描结果，任意路径返回 404。
- `POST /api/deploy/legacy-ignore`：body `{ path, ignored? }`，忽略（`ignored` 不为 false）或重新显示某个旧配置目录的迁移提示，记录在 `<configDir>/.legacy-config-ignored.json`。
- `POST /api/deploy/update`：不需要 body。按当前已保存的 env/配置重新部署，只在本次任务强制构建前拉取最新代码（依次尝试 github 远端、配置的 GitHub 仓库、`origin`），不会把强制开关写回 env。成功返回 `{jobId, oneTime?}`，busy/residual 与 `apply` 相同的结构化 409；还没有部署配置时返回 400。
- `POST /api/deploy/github-repo`：body `{ repo }`，把 GitHub 镜像地址（`owner/repo` 或完整 GitHub URL，空串表示自动识别）写入实际生效的 env 文件，只改这一个键，不重启服务；保存后版本对照立即使用新值。返回 `{ ok, repo }`（归一化后的 `owner/repo` 或空串）；格式不正确返回 400，部署任务运行中返回 409。
- `POST /api/deploy/lan-credentials`：body `{ password, confirm }`，设置外网/局域网共用的登录密码；两次必须一致，长度 8–128。立即写 `<configDir>/lan-proxy.credentials`，lan-proxy 下次请求即生效，旧 Cookie 全部失效，不需要重启。返回 `{ ok, lan: { urls, note } }`，不回显密码。
- `GET /api/health`：返回 `ok`、`role`、版本、`pid`、`uptime`、`dataDirWritable`、`webDist`、内存和活跃会话数；不再有令牌相关字段。
- `POST /api/settings/test`：测试接口配置；`POST /api/settings/balance`：查询一套已保存配置的剩余余额（目前支持 DeepSeek；Gemini 等没有余额接口时返回 `supported: false` 和说明）；`GET /api/usage`：用量与成本。

会话变更防抖写入 `dataDir`；单条正文最多 200k 字符，每会话保留最多 5000 条、序列化后 8MB，超限先丢最旧的非用户消息。SIGTERM 时把未落盘的会话 flush 到磁盘（有界重试）。

## 页面功能

手机和平板上，页面或会话记录滚动到顶部后继续下拉，松手即整页刷新（重新加载最新的前端构建）；这类设备的顶栏不再显示刷新按钮。命令行页刷新会重建 shell，手势容易误触，因此仍保留顶栏按钮。桌面继续使用顶栏按钮。

### 项目页与总览

项目页（`/projects/<id>`）列出该项目的对话，底部输入框可直接发起新对话：

- 提交后停留在项目页，新对话立即出现在列表；点列表项才进详情。本轮完成显示绿色对勾，其余状态是彩色圆点。
- 新建对话立即用用户首条消息的原文做标题（取第一行、折叠空白、最多 40 字，只发图片时显示「新对话」）；首个成功轮次结束后，服务端让 agent 根据用户请求和助手最终回复总结一个更贴合结果的标题，自动替换它。用户在这之前手动改过名则以手动标题为准；总结失败不改变会话状态，下一次成功轮次会再试。
- 有对话等待提问或授权时，回答表单直接展开在该行下方，不用进详情。
- 每行右侧显示最近一轮的运行信息：运行中显示已运行时长（每秒刷新，主轮结束但子 agent 收尾时继续计时），结束后显示结束时间（当天只显示时分）。下面再显示这场对话的累计 token 总量和成本（接口未配置价格时只显示 token），悬停可看输入、输出、缓存读写和调用次数明细；用量在每轮结束、页面重新可见和连接恢复时刷新，另有 60 秒兜底刷新。
- 首页（`/`）每个项目左侧的灯汇总项目内会话分支的灯色，按橙 > 黄 > 青绿 > 绿 > 灰取优先级最高的一个：橙=有未提交改动，黄=有提交但未合入，青绿=做过答复且没有代码改动，绿=已合入，灰=本轮还在进行且还没有产出提交。项目里没有任何分支（包括还没有会话）时显示空心灯；项目目录不可用时仍显示红点（优先）。会话快照随 SSE 实时更新，有活跃会话时每 5 秒、空闲时每 20 秒刷新分支状态，每个项目单独返回后立即更新自己的灯（慢项目不阻塞其它项目）；重新进入页面时先显示上次缓存的灯色再在后台刷新，页面不可见时暂停；刷新完成前沿用原来的活动灯（有进行中的对话闪烁，否则灰点）。项目里只要有会话正在运行（phase 为 `running`），灯就在当前灯色上叠加缓慢的呼吸效果，会话转入排队、等待确认或结束后恢复常亮；不可用项目的红点不呼吸。呼吸状态随会话事件实时更新。

「总览」把所有项目的对话放在一页：

- 按「等待确认 / 进行中与排队 / 失败与已停止 / 最近完成」分组，置顶在最前。
- 搜索标题、摘要和正文（服务端搜索，没打开的对话也能搜到）。
- 每行可直接改名、置顶/取消置顶或进入详情；等待确认的对话在行下方直接展开回答表单。
- 底部是按接口分组的 token 和成本汇总，再列出最耗用的对话。

详情页工具条可改名、置顶、导出和「继续上次」。标题下方显示项目名和这个会话自己的工作目录（git 项目是 worktree，隔离会话是独立子目录），点路径会到命令行页并在该目录启动 shell；手机和平板不显示路径。输入框上方自上而下依次是工作流/子任务进度条、当前改动（Diff）和排队消息面板：对话正在跑时 Enter 默认排队，当前轮结束后依次执行；`Ctrl+Enter`（macOS 上 `Cmd+Enter`）插话，立即交给正在跑的 agent。每条排队消息可以「现在发送」、编辑或删除（触摸端长按发送按钮等同插话，队列条目上的按钮常驻）。排队消息只显示在输入框上方的排队面板里，不占据对话记录的位置；轮末被 agent 真正取走时才写进消息记录，并接着显示它自己的回复。删除只从队列里移除；排队消息全部处理完后不会继续停在“排队”。发送时先在本地渲染并标「发送中」，服务端确认后换成正式条目，失败则撤回并把内容放回输入框。「导出 Markdown」保存用户、助手、工具、thinking 和图片链接。

运行时、有后台任务或排队消息时，可回滚的每条用户消息仍可点气泡直接编辑，下方同时显示「⋯」菜单，提供回滚到这条消息之前、编辑并重新发送和分叉新对话（行为见[会话机制](#会话机制)）；确认操作后会先停止会话再执行，面板会提示将停止的后台任务和丢弃的排队消息。回滚/分叉/重发前的选择在气泡旁的内联面板里完成，不弹阻塞式对话框，点面板外或按 Escape 收起；点编辑框外的区域会直接取消编辑。当前对话回滚重发时面板里有「同时回滚代码改动」勾选项；需要先停止会话时该项禁用，停止后只能回滚对话。回滚后输入框为空时会自动填回原消息文本。旧版本发送的消息没有 SDK 标记，不显示这些操作。

### 附件、语音、定时任务

输入框支持图片和文本附件：

- 可点附件按钮或直接粘贴图片，一条消息最多 4 张。支持 JPEG、PNG、GIF、WebP；长边先缩到 1568px，GIF 原样发送（≤5MB）。
- 图片存在 `<dataDir>/images/<对话 id>/`，会话 JSON 只留引用，归档时一起删除；图片接口只允许当前会话记录过的 id。
- 可只发图片；摘要显示 `[图片 ×N]`。没有文字时标题先占位成「新对话」，首个成功轮次结束后由 agent 根据对话内容总结。
- 文本附件最多 3 个，单文件 100KB、合计 150k 字符，支持常见文本和代码扩展名；发送前内联进消息，不单独存盘。
- 模型是否接受图片取决于接口和模型；不支持时接口错误照常显示在对话里。

麦克风按钮使用 iPhone Safari 自带语音识别（Web Speech API，iOS 14.5+），不需要密钥：按住说话，松开后把结果接在输入框内容后面。页面必须是 HTTPS；需在系统设置里打开「Siri 与听写」，识别联网走 Apple 服务。从主屏幕以「独立网页」打开时不支持，请在 Safari 标签页使用；不支持的浏览器（如桌面 Firefox）按钮禁用。

项目页的「定时任务」按固定间隔自动新建对话，每个任务保存 prompt、接口、模型、effort 和间隔（5 分钟–7 天）：

- 到点像手动开对话一样创建独立 worktree/目录，跑完就是普通对话，可继续、改名或归档。
- 任务存在 `<dataDir>/schedules.json`，随 `dataDir` 备份；服务重启后继续计时。
- 每轮失败写入 `lastError`，下次运行时间照常后推，避免每 30 秒重试。「立即运行」只在启用时可用，运行中不能重复触发。
- 项目或接口配置被删除后，任务在下一次运行时记录错误，需要到页面停用或删除。
- 接口：`GET|POST /api/projects/<id>/schedules`，`PATCH|DELETE /api/projects/<id>/schedules/<sid>`，`POST .../<sid>/run`。
- Webhook 触发：开启后生成只属于这条任务的 URL（`POST /api/hooks/schedules/<token>`，token 为 32 字节随机值），外部服务每次 POST 触发一次运行。同一日程可用 `Idempotency-Key` / `X-GitHub-Delivery` 头（没有时用请求体哈希）去重 24 小时；每个 token 每分钟最多 60 次，请求体上限 256 KiB。无效 token 只按来源 IP 限速，不影响正常登录/API 的失败限速。
- Webhook token 在 URL 路径里，反向代理、网关和负载均衡的访问日志可能原样记录：请不要对 `/api/hooks/schedules/` 记录原始路径（关闭 access log 或对路径脱敏）。token 会写进 `schedules.json`，轮换后旧 URL 立即失效。
- 「把请求体附在 prompt 后面」会把外部 JSON 截断到 8 KiB 附在任务 prompt 后，并标注为不可信输入。这只是提示而非隔离：外部事件来源不完全可信时（例如第三方 Issue/PR 正文），请限制任务所在项目的权限，不要使用 `bypassPermissions`，避免 agent 被诱导执行越权操作。

项目页的「监听整合」（也支持先点「选择」勾选多个会话再点「监听整合」）用于多会话并行开发后的脚本化等待与统一收尾：

- 勾选要监听的若干个会话，指定最终审核修订所用的接口、模型和 effort，以及可选收尾动作（提交、Merge / Rebase 合入主分支、推送、部署）和额外说明。打开面板时默认预选运行中 / 排队 / 等待确认的会话，以及已完成但工作区还有未提交改动的会话（橙灯）；失败、停止、配置中的会话即使有改动也不会预选，避免任务刚创建就暂停。已在活跃监听任务中的会话不会重复预选；之前监听任务创建的整合审核会话（`[监听合并]` 标题，含监听记录已删除的）也不会自动选中，避免把上一轮收尾产物再次整合。默认勾选最多 20 个且优先保留运行中的会话。
- 等待阶段由服务端订阅会话事件脚本化执行，不启动轮询对话、不消耗模型 token；服务重启后仍会从 `<dataDir>/batch-watches.json` 恢复监听。
- 任一被监听会话失败、已停止、进入「等待确认」或被删除时，任务暂停并标出具体原因。等待确认的会话在用户回答/确认后会自动继续监听，不需要手动恢复；失败、停止或已删除的会话在重试、重新运行等恢复推进后同样会自动继续。也可以手动点「重新检查并继续」，或选择「跳过异常会话继续」/单独跳过某个会话。
- 所有未跳过的目标会话完成后，服务端自动采集各会话的工作区变更、提交记录与末轮说明，创建指定模型的整合审核会话统一审核修订并按所选收尾动作落地。
- 「集成评审」默认不勾选。勾选后，整合审核会话完成（含 Merge / Rebase 合入主分支）会再启动一个只读评审会话，用单独选择的接口、模型和 effort 评审集成分支相对主分支的整体改动；评审会话只报告问题，不改代码、不提交、不推送、不部署。服务端会记录整合会话的起始提交，即使集成分支已经合入主分支，也能按该基线列出本次整合引入的全部改动。集成评审进行中任务状态为「集成评审中」，评审会话结束（通过或失败）后才把任务标记为完成或失败；编辑监听设置时也可以随时勾选、取消或更换集成评审的模型。不勾选时不会启动集成评审会话；整合审核会话只有在合并/变基出现代码冲突，或审核中发现跨会话不兼容并做了修订时，才针对这些改动重点复查，没有冲突就不在最后阶段额外做整体代码评审，完成收尾动作并跑通测试与构建即可。
- 脚本监听中、已暂停或启动失败的任务会作为一条会话条目出现在项目列表里；创建成功后整合面板自动收起，点开条目即可查看来源会话、处理暂停，并「编辑监听设置」增减被监听的会话、更换审核接口/模型/effort、调整提交与 Merge / Rebase / 推送 / 部署等收尾动作、勾选或更换集成评审模型，以及额外说明；保存后条目自动收起，任务按新设置重新求值。审核会话已经创建后不能再改设置。进入审核整合后监听条目仍然保留，状态胶囊继续显示「审核整合中」，不在开始工作时消失；整合审核会话同时作为普通会话条目展示。
- 整合面板分为「新建监听」和「历史监听」两页：默认只露出创建表单，历史记录单独一页，每页 5 条、可上一页/下一页，手机上不用长距离滚动；点条目的「详情」才展开被监听的会话列表、暂停/失败原因以及恢复、编辑、取消、删除等操作。

项目页的「应用diff」用于把别处生成的补丁直接落到一个新的开发会话里：

- 点开后粘贴 `git diff` / unified diff，选择接口、模型和 effort，提交后服务端像手动新建对话一样创建独立 worktree，先在工作区应用补丁，再把「应用diff成功」和 `git apply --stat` 的修改文件概要作为首条消息发给 agent；改动不会自动提交。
- 补丁格式错误或与当前工作区上下文对不上时整体失败（`git apply` 是原子的，不会留下半套改动），会话一律不创建，新建的 worktree 也会被清理。
- 只有 git 项目可用；diff 文本上限 8,000,000 字符。接口：`POST /api/projects/<id>/apply-diff`，body `{ diff, providerId, model, effort? }`，返回新建会话。

### 命令行

「命令行」页（`/terminal`）在浏览器里打开开发机的交互式 shell：

- 顶栏「命令行」进入。新连接默认在运行服务的用户主目录启动 `$SHELL`（不可用时退回 `/bin/bash`）；在项目的会话列表页点「命令行」时，shell 改在该项目配置的仓库路径（`projects[].path`）下启动；在会话详情页点标题下的工作目录，或在会话页点顶栏「命令行」，shell 在该会话自己的工作目录（git 项目的 worktree 或隔离目录，`/terminal?session=<id>`）下启动。页面 meta 会显示实际目录。是真实 PTY：`vim`、`top`、`Ctrl-C`、彩色输出和窗口尺寸自适应都正常。
- 顶栏的「复制」「粘贴」按钮用于触屏等不方便用快捷键的设备。复制优先取选中内容；没有选中（例如触屏上不方便选中终端文本）时复制当前可见屏幕，不含滚动区。粘贴把剪贴板内容原样写入终端并遵守 bracketed paste，不会自动回车；局域网 HTTP 或权限被拒等读不到剪贴板的场景会弹出输入框，手动粘贴后点「发送」。
- 每个浏览器连接对应一个独立 PTY；离开页面、刷新或点「重连」会结束旧 shell 并新开一个（不保留上次的目录和历史）。同时最多 4 个命令行，超出的连接提示后关闭。
- 传输用普通 HTTP：`GET /api/terminal/<id>/stream` 是 SSE 输出，输入和尺寸用 POST。没走 WebSocket，是为了让手机浏览器和入口代理都能稳定工作，lan-proxy 也不需要额外转发 Upgrade。
- 鉴权与 `/api` 完全一致：Host 白名单、跨站拦截都照常校验，登录由 lan-proxy 的同源 Cookie 负责；失败时页面提示连接中断。
- **命令行就是运行服务那个系统用户的完整 shell**，能读 `dataDir` 里的 API key 和整台机器。只通过可信入口（带登录密码的 lan-proxy、SSH 隧道）暴露；不要把未加认证的端口直接放到公网。不需要时用 `terminal: false` 或 `QUBIUS_TERMINAL=0` 关闭。
- shell 继承服务进程的环境变量，但会按名字脱敏凭据：只处理 `QUBIUS_`、`REMOTE_CODER_`、`EDGECTL_` 前缀的变量（不区分大小写），前缀之后的名字只要包含 `TOKEN`、`SECRET`、`PASSWORD`、`PASSWD`、`API_KEY`、`CREDENTIALS`、`COOKIE` 任一片段就剔除，避免一条 `env` 就把凭据显示在屏幕上；其它前缀或无前缀的变量（如 `GITEA_TOKEN`、`ANTHROPIC_API_KEY`）照常保留。脱敏只避免 `env` 输出被误显示，不改变命令行能直接读 `<configDir>/env`、`dataDir` 里令牌和密钥这一事实。
- 输出带背压：浏览器读得慢（手机网络差、标签页被节流）时，服务端发送缓冲超过 1 MB 就暂停读取 PTY，排空后再继续，`yes` 或 `cat` 大文件不会撑爆服务端内存。
- `node-pty` 没编译成功时只有这个页面不可用，会显示「终端不可用」，其它功能不受影响。

### 技能页

「技能」页（`/skills`）按来源域管理磁盘上的 Claude Code 技能：

- 用户级：`<CLAUDE_CONFIG_DIR>/skills`（默认 `~/.claude/skills`）。
- 项目级：每个项目主检出的 `.claude/skills`；worktree 和隔离目录的会话也从这里读，和 `.claude/` 其他配置一致。
- 插件：`<CLAUDE_CONFIG_DIR>/plugins` 下插件自带的技能，只读。

可以查看 SKILL.md、启用/停用、编辑已有技能，或在用户级/项目级新建技能（写入 `<域>/<名字>/SKILL.md`，frontmatter 必须有 `name` 和 `description`）。停用不删除文件，只把技能从 SDK 的 `skills` 过滤列表里去掉；开关存在 `<dataDir>/skills.json`，对下一轮或新对话生效（进行中的 query 会在下一条消息前重启）。插件技能只能切换可见性，不改插件文件。

只列出磁盘上的技能，Claude Code 内置技能不在这个页面里。接口：`GET /api/skills`、`GET|PUT|PATCH /api/skills/<域>/<名字>`、`POST /api/skills`。

「安装技能」支持 HTTPS Git 地址、`owner/repo` 简写（按 GitHub 展开）和本地目录，可指定子目录、分支/标签和目标目录名；只复制包含 SKILL.md 的目录，不执行仓库内容，并拒绝符号链接、路径穿越、非普通文件以及超过 200 个文件 / 8 MB 的技能。名称冲突时返回 409，可改名或覆盖；覆盖和更新前会把旧目录备份到 `<dataDir>/skill-backups/<域>/<技能名>/<时间戳>`，不写入技能目录。安装记录存在 `<dataDir>/skills-installed.json`，只有有记录且目录匹配的技能才能更新/卸载；本地改过的技能在更新时需要显式确认。接口：`GET /api/skills/registry`、`POST /api/skills/registry/install`、`POST /api/skills/registry/update`、`POST /api/skills/registry/uninstall`。

### MCP 服务器页

「MCP」页（`/mcp`）合并展示 Claude Code 的三个 MCP 来源：

- 用户级：`<CLAUDE_CONFIG_DIR>/.claude.json`（默认 `~/.claude.json`）顶层的 `mcpServers`。
- 项目本地：同一个文件里 `projects[<项目主检出路径>].mcpServers`。
- 项目级：项目根目录的 `.mcp.json`，通常随仓库共享。

stdio 条目可以编辑 `command`、`args`、`env`，写入直接改原文件并保留条目上的 `type`、`timeout`、`headers` 等其它字段，以及文件原有缩进、顶层其它键和结尾换行；写入是原子替换，权限固定 0600。URL 类型（http/sse/ws）只读展示，不能编辑。读取接口里的 env 值一律返回掩码 `********`；保存时把掩码原样提交表示沿用原密钥，删掉某个键表示删除该变量。

启用/停用不修改 MCP 源文件，状态存在 `<dataDir>/mcp-servers.json`；运行时在启动 query 时把停用名字转成 `disallowedTools`（`mcp__<名字>`），所以对之后的新会话或下一轮重启生效，不中断进行中的对话。Claude CLI 仍可能启动被停用的服务器进程，只是模型看不到也用不了它的工具。只有项目 `.mcp.json` 里的条目支持删除，用户级和项目本地条目只能编辑，避免误删本机配置。

「测试连通性」会启动一次 stdio 服务器（换行分隔的 JSON-RPC）或向 URL 发一次 initialize，握手成功后尽力列出工具；超时、启动失败会返回摘要，摘要里的 env/headers 值会先脱敏。项目 `.mcp.json` 是符号链接时列表和写入都会拒绝，避免不可信仓库把读写引到项目目录之外。

接口：`GET /api/mcp-servers`、`PUT|PATCH|DELETE /api/mcp-servers/<域>/<名字>`、`POST /api/mcp-servers/<域>/<名字>/test`。

### Git、用量、推送

git 项目的每个对话是独立分支（新会话 `qubius/<对话 id>`，旧会话 `qoder/<对话 id>` 或 `remote-coder/<对话 id>`）。详情页「Git」可查看分支、是否干净和改动文件，填信息后提交，或「提交并推送」（`git push -u origin HEAD`），也可只推送已有提交。只允许在会话自己的分支操作，且要等本轮结束；agent 在跑时返回 409。没有 `origin` 只能提交；推送失败的输出会抹掉 URL 里的用户名密码。

会话列表和详情页把分支名放在标题左侧、与标题同一行，不额外占一行高度（缩写成 `qubius/<uuid 前 8 位>`，完整名字在悬停提示里）；总览页在标题下方的副行里显示分支名。

`GET /api/usage` 汇总所有对话的 token：

- 总调用次数，以及输入、输出、缓存读、缓存写 token。
- 按接口分组；填了价格时同时给出估算成本（美元）。
- 按对话列出 token 和成本，总览页展示前十条。
- 归属按会话**当前**的接口计算；中途换过接口时，之前的 token 也归到新接口和新价格。

价格只是按所填单价的算术，不含订阅额度、折扣或汇率。

设置页每套配置的「查询余额」会用已保存的密钥调用服务商的余额接口：DeepSeek 调用 `GET https://api.deepseek.com/user/balance`，显示总余额、充值和赠送金额；Gemini 和 Anthropic 官方接口没有余额查询，按钮只提示到各自控制台查看。查询不需要重启，结果只在页面里显示，不落盘。

页面是 PWA，对话每轮结束（完成或失败）以及停下来「等待确认」时可给手机发系统推送；用户主动停止不推送。推送只跟「本轮结束」走，后台子 agent 稍后完成不会再单独推送。等待确认的标题是「项目名 · 等待确认」，正文是问题首行或需要授权的工具名和路径；默认不自动拒绝、不显示倒计时（可在「设置 → 确认超时」调大）。

- 「设置 → 推送通知」里开启并允许权限；订阅存在 `dataDir/push/subscriptions.json`，最多 20 台设备。
- VAPID 密钥在首次打开设置页或首次推送时生成到 `dataDir/push/vapid.json`，备份 `dataDir` 时要一起备份；删掉后每台设备需重新开启。
- 推送正文端到端加密后交给浏览器厂商的推送服务，服务端不依赖第三方账号。
- 点击通知打开对应对话；「发送测试通知」验证整条链路，返回 `sent` / `failed`。
- 页面必须 HTTPS。iPhone 需 iOS 16.4+，先在 Safari「添加到主屏幕」，再从主屏幕图标打开；Safari 标签页收不到。权限被拒后需到 iOS 设置里重新允许。
- 从主屏幕「独立网页」打开时语音输入不可用，两边的推送订阅互不影响。
- 同一对话的推送用 `tag` 互相替换，等待确认和完成/失败共用一个 tag，后到的替换前一条。
- 接口：`GET /api/push`、`POST /api/push/subscriptions`、`DELETE /api/push/subscriptions`（`{ endpoint }`）、`POST /api/push/test`。浏览器返回 404/410 的失效订阅自动删除。

### Diff 评论、PR/MR 与多模型对比

- **Diff 栏落地状态**：详情页输入框上方的 Diff 栏显示四个状态胶囊：提交（已提交 / 未提交 / 无改动）、合入 main、推送、部署。合入看本地 main（没有时退回 master），推送看 `origin/main`（或 `origin/master`），部署看主实例正在运行的构建；远端 main 已包含分支时也视为已合入，避免本地没 fetch 时出现「未合入 + 已推送」。分支从未提交过代码时只显示「无改动」；无法判断的步骤不显示胶囊。页面可见时每 20 秒刷新一次，一轮结束和 Git 面板提交/推送后立即刷新。
- **Diff 评论**：详情页「Diff」面板按文件/行留言，可以标记解决、编辑或删除；每个会话最多 200 条，正文最多 2000 字。点「发送给 agent」会把所有未解决评论拼成一条带文件和行号的 prompt 发给当前对话，不会自动把评论标记为已解决。评论存在 `<dataDir>/diff-comments/<对话 id>.json`；删除会话或归档清理本地副本时会一并删除。
- **PR/MR**：Git 面板使用本机已登录的 `gh`（GitHub）或 `glab`（GitLab），qubius 不保存托管平台 token。创建前会先校验 HEAD 是会话分支（`qubius/`、`qoder/` 或 `remote-coder/`），再普通推送（不 force）；面板显示 state、mergeable 和 checks。GitHub 返回检查明细；GitLab 从 `head_pipeline`/`pipeline` 读取 pipeline 状态，没有 pipeline 时 checks 为空。开启「监视」后，页面可见时每 30 秒刷新一次，状态或检查变化时提示；失败检查可以一键把摘要发给 agent。CLI 未安装/未登录时只影响这个面板。
- **自动合并与自动跟进**：面板可对 GitHub PR 开启/关闭 auto-merge（squash / merge / rebase，按仓库允许的方式），对 GitLab MR 开启/关闭 merge when pipeline succeeds；失败时展示 gh/glab 的错误摘要。可选的「自动跟进」默认关闭，开启后面板自动进入监视；每次轮询发现新的失败检查（按 PR 编号 + head SHA + 失败项判重）或新评审评论时，把摘要发给当前会话，或按配置新建一个只做诊断的会话；同一事件只处理一次。记录在 `<dataDir>/pr-followup.json`，带最小间隔（默认 60 秒）和每小时上限（默认 6 次）。GitHub 会额外读取行级 review comment，GitLab 额外读取 MR notes。
- **多模型对比**：输入区下方「多模型」可以选 2–4 个接口/模型/effort 组合；git 项目每个组合创建一个普通对话（各自独立 worktree），非 git/isolated 项目各自独立目录。只有全部创建成功才清空草稿。对比记录存在服务端 `<dataDir>/multi-model-groups.json`，每个项目最多 20 组，跨设备可见；对比面板里的状态和成本通过 `GET /api/projects/<id>/sessions` 和 `GET /api/usage` 读取。

### CLI 与 MCP

- CLI：`node tools/qubius.mjs`。支持 `project list`、`session list/show/create/send/wait/stop`、`schedule list/run`；`--json` 输出 JSON，`--prompt -` 或文本参数 `-` 从 stdin 读。服务地址用 `QUBIUS_URL`（默认本机回环，不需要令牌）。
- `session wait` 每 2 秒轮询一次，默认 600 秒超时；`completed` 退出 0，`needs_input` 退出 2，超时退出 3，失败/停止/其它错误退出 1。
- MCP：`node tools/qubius-mcp.mjs` 是 stdio MCP server，提供 `qubius_project_list`、`qubius_session_list/create/send/wait/show` 工具。请直接用 `node` 启动；通过 `npm run qubius:mcp` 启动时，npm 的条幅会写到 stdout，可能污染 MCP 协议流。

## 归档和保留期

配置 `archive` 后，会话列表不会无限保留。归档根目录必须对运行服务的用户可写：

```bash
sudo mkdir -p /archive/qubius
sudo chown "$(id -un):$(id -gn)" /archive/qubius
```

- 到期前 7 天先做快照（只复制、不删除），最晚不晚于第 23 天：SDK 默认 30 天清理 transcript，`retentionDays` 很长时也不能等到临近到期才快照。`retentionDays <= 7` 时最多提前 1 天（`= 1` 时快照与删除同一步）。
- 快照时点按 Claude Code 默认 `cleanupPeriodDays = 30` 计算；改小它需相应提前快照。
- `retentionDays` 只作用于会话列表（本机 SSD 副本）：超过这个天数后，先确认归档完整（meta 里每个文件 sha256 校验通过），再删除会话 JSON、图片、worktree/独立目录和 transcript。
- 冷存储（`archive.dir`）里的归档不按天数清理，只有手动永久删除才会消失。
- 布局：`<archive.dir>/<instance>/` 下 `sessions/<id>.json`、`sessions/<id>.meta.json`、`images/<id>/`、`sdk/projects/...`、`sdk/session-env/<id>/`。
- 快照只在 HDD，不出现在项目页归档列表；SSD 会话到期后才显示。手动归档后也会出现在归档列表。
- 手动归档（界面「归档」；API 仍是 `DELETE /api/sessions/<id>`）会先冷备份（已配置 `archive` 时），校验通过再删除 SSD 副本；归档副本保留，直到在归档面板永久删除。冷备份或删除失败时中止并保留会话，可修复后重试。未配置 `archive` 时「归档」是真删。
- 冷备份完成但本机副本没删掉时（常见原因：worktree/目录被会话里的终端或后台进程占用），归档 meta 会标记为待清理：会话仍留在列表里，归档面板显示「待清理」和「重试清理」按钮。重试只补做没完成的步骤，不会重新复制整份归档。删除目录前会关闭本实例在该会话目录（含子目录）下打开的命令行，并在 Windows 上用 `taskkill /T` 把 PTY 启动的子进程一并结束；目录仍被占用时按 100ms～10s 退避重试（约 30 秒，只提示一次），仍失败才保留待清理状态。Windows 上对确认属于会话/单元布局的 worktree 直接递归删目录再 `prune` 注册项，避免 `git worktree remove` 以 `Directory not empty` 失败后把整棵目录重删一遍；其它平台在 `git worktree remove` 删一半（注册项已消失、目录还在）时同样按已注销处理，直接递归删目录。
- git 项目的会话列表里，分支标签用底色表示会话走到哪一步：绿色=分支已合入 main（没有 main 时依次退回 master、`origin/main`、`origin/master`；分支 tip 是基准分支的祖先，或分支领先基准的每个提交都有补丁等价的提交，即算合入；ttb / ttbm 直接收尾、以及先 rebase / cherry-pick 到别的分支再合入 main 都成立）；黄色=有提交但还没合入；橙色=worktree 里有未提交改动（含未跟踪文件），归档会连同这些文件一起删掉；青绿色=已经做过一轮 agent 答复且没有任何代码改动（分支 tip 仍等于 reflog 里的创建提交）；灰色=当前这一轮还在进行（排队 / 运行中 / 等待确认），且本轮还没有产出提交（分支 tip 仍是本轮开始前的提交）。消息刚发出去时先显示灰灯；本轮一旦提交了代码，就按合入状态显示黄灯或绿灯，不会被灰灯盖住；有未提交改动时橙灯优先。合入状态、untouched 和分支 tip 的提交时间来自 `GET /api/projects/<id>/merge-status`（`base` / `merged` / `untouched` / `dirty` / `tipTimes`），有活跃会话时每 4 秒轮询，空闲时每 20 秒兜底，会话回合结束/阶段变化时立即刷新；服务端按 ref 指纹缓存合入结论、按 `(base OID, branch tip OID)` 缓存 `git cherry`，并对项目响应做 1.5 秒单飞缓存，事件触发的刷新带 `?fresh=1` 跳过轮询缓存。主检出状态来自单独的 `GET /api/projects/<id>/head-status`（响应 `{ head }`）：当前分支、未提交改动数（`dirty`，按新增/修改/删除分类为 `added` / `modified` / `deleted`）和相对上游的 `ahead` / `behind`（没有上游时为 `null`），与分支灯并行加载、互不阻塞；会话列表搜索栏右侧用 posh-git 风格显示为 `分支名 +n ~n -n ↑n ↓n`（`+` 新增，含未跟踪文件；`~` 修改；`-` 删除；三项固定显示），完整说明在悬停提示里。旧接口仍支持 `merge-status?head=1` 附带 `head`。
- 「全部归档」确认弹窗里有「仅归档已合入 main 的会话」勾选项，默认勾选，只归档分支已合入基准且没有未提交改动的会话，包括做过答复但没有代码改动的（青绿灯）；未合入的、有未提交改动的（橙灯）、没有分支的会话保留。取消勾选会归档其余所有可归档的会话（包括未合入和有未提交改动的）。运行中（排队 / 进行中 / 等待确认）的会话始终保留，不参与「全部归档」。勾选项只对能找到基准分支的 git 项目显示；找不到 main 时弹窗会明确提示将归档全部可归档的会话，非 git 项目同样只跳过运行中的会话。
- 「全部归档」和批量删除由服务端任务执行：`POST /api/archive/batch`（202，body `{projectId, ids}`）创建，`GET /api/archive/batch` 读取当前或最近一次任务，`POST /api/archive/batch/cancel` 终止（不再提交新目标，在途删除结束后落定），`DELETE /api/archive/batch` 关闭已结束的结果。同一实例同时只运行一个批量任务，运行中再次创建返回 409。任务运行中最多并发处理 3 个会话，每个会话删除前按服务端最新状态复查，运行中的会话会跳过；页面整页刷新后通过 GET 恢复进度、统计和正在处理的会话。
- 归档面板可查看、恢复和永久删除。恢复先校验所有文件，再把会话、图片和 transcript 写回 SSD。
- 恢复时重建 cwd：git 会话重建 worktree/分支（分支不在时从当前 HEAD 新建），隔离会话重建 `<项目目录>/<对话 id>`。路径只从当前配置推导，不使用归档 JSON 里的旧 cwd；之前的未提交改动不会恢复。
- 同名会话还在、项目已从配置移除、项目目录不存在、或正在归档/清理时返回 409。
- 未配置 `archive` 时 `status` / `sessions` 返回 `enabled: false`，详情、恢复、删除归档和整理返回 503。
- 接口：`GET /api/archive/status`、`GET /api/archive/sessions?projectId=<id>`、`GET /api/archive/sessions/<id>`、`POST /api/archive/sessions/<id>/restore`、`DELETE /api/archive/sessions/<id>`、`POST /api/archive/sweep`（202，用 status 的 `sweeping` 判断结束）、`GET/POST/DELETE /api/archive/batch`、`POST /api/archive/batch/cancel`。
