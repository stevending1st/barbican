# 演示 Runbook（瓮城 Barbican）

PRD §6 八分钟演示脚本的操作映射。话术要点见 PRD 6.3；本文档是场景触发命令的唯一事实来源。
以下命令默认在**仓库根目录**执行。

## 演示前检查清单

1. **生成密钥**（首次）：`pnpm gen-keys` → `keys/scout-private.pem` + `keys/gate-public.pem`（均被 gitignore 拦截，不入库）
2. **预置演示数据**（首次）：`pnpm seed-demo` → `demo.db`（users 表约 1000 行，含敏感字段与 13 地区码身份证，供脱敏顺序演练；*.db 被 gitignore）
   - 可选政务数据：`python scripts/import-gov-catalog.py` → 追加 `gov_resources` / `gov_fields` 两表（各 23897 行，来自浙江省政务数据资源目录 xlsx；不动 users 表，可重复运行）。源 xlsx 的 dimension 元数据损坏，脚本用 openpyxl 普通模式加载，勿改为 `read_only=True`。
3. **构建**：`pnpm build`（shared → 三 app 依序；生产模式启动依赖此步）
4. **预热**：barbican 启动即自动预热（Wasm 加载 + 空任务）；演示前可再跑一次任意查询确保顺滑

## 三终端分屏启动（左 / 中 / 右）

> env 前缀语法：Git Bash / Linux 用 `VAR=value 命令`；PowerShell 用 `$env:VAR='值'; 命令`。
> 各 env 中的相对路径一律按仓库根解析（pnpm 会切换 cwd，代码内部已处理）。

| 终端 | 命令 | 角色与预期展示 |
|---|---|---|
| 左 · 外网斥候 | `LLM_PROVIDER=mock SCOUT_PRIVATE_KEY_PATH=keys/scout-private.pem pnpm dev:scout` | 打印生成代码 / AST 拦截；随后浏览器打开 http://localhost:3000（三栏 UI：左标题+状态 / 中代码编辑器 / 右对话） |
| 中 · 网闸城门 | `GATE_PUBLIC_KEY_PATH=keys/gate-public.pem pnpm dev:gate` | 彩色摆渡日志（黄=过程、绿=摆渡完成、红=拦截） |
| 右 · 内网瓮城 | `pnpm dev:barbican` | 沙箱执行 / 超时熔断 / 出口脱敏日志 |

- `LLM_PROVIDER` 缺省即 `mock`（关键词夹具，无 API key 可独立演示）；真实 LLM 用 `LLM_PROVIDER=openai` + `LLM_API_KEY` + `LLM_MODEL`（+ 可选 `LLM_BASE_URL`，OpenAI 兼容端点——换 provider 零改码）。DeepSeek 预设：`LLM_BASE_URL=https://api.deepseek.com` + `LLM_MODEL=deepseek-flash`（旗舰 `deepseek-v4-pro`；设置页有「DeepSeek」快速预设按钮，一键填充、只需再填 API key）。
- 也可**运行时在网页 UI 切换**（免重启）：主页「模型设置」→ 设置页填 provider / model / base URL / API key → 保存后回主页提问即生效。配置存于浏览器 localStorage、随每次提问发送；留空字段回落服务端 env；左屏终端日志打印「本次生成配置：provider=…（来源 UI 设置/环境变量/默认）」。API key 仅随请求发送、服务端不记录——但会明文存于本机浏览器，仅适用于本地演示。配色方案设置（亮/暗）同在设置页，存于本机浏览器、刷新后保持，即选即生效。
- dev 命令为 tsx watch / next dev（源码级，便于彩排排障）；更稳的生产模式（先 `pnpm build`）：
  - gate：`GATE_PUBLIC_KEY_PATH=keys/gate-public.pem node apps/gate/dist/index.js`
  - barbican：`node apps/barbican/dist/index.js`
  - scout：`LLM_PROVIDER=mock SCOUT_PRIVATE_KEY_PATH=keys/scout-private.pem pnpm --filter @barbican/scout exec next start -p 3005`（端口可自定义）

## 四场景速查（PRD 6.2 映射）

> **M2 起 UI 提问多一步：意图澄清。** 系统不把一句话直接翻译成代码，但也不把你当需求分析师——
> 只问「只有你知道」的两件事：**判断对象**与**要回答什么**。结论形态由系统按目标推定（`inferOutputForm`）；
> 用途是否提问、缺省取哪一档，由部署方策略 `SCOUT_USAGE_POLICY` 决定（`strict` / `balanced` / `ask`，未配置为 `strict`）。
>
> 演示机默认 `strict`：未指定用途时按**对外出证**评估。这不是刁难——缺省宽松等于系统替你把风险调低了，
> 真拿去对外出证时记录上写的却是「内部决策」，合规评估就此失真。要放宽必须由人点，
> 点过之后 `usageSource` 记为 `human`，留痕可查。反过来，`SCOUT_USAGE_POLICY=ask` 则每次都由人指定用途，
> 系统不替人决定——两种口径都合规，区别只在「谁承担缺省值的责任」，这件事不该由代码单方面定。
>
> | 演示点 | 输入 | 预期 |
> |---|---|---|
> | 零问（打扰最少的情形） | `统计各城市用户数量分布` | 不问直接生成——对象/目标/形态模型都拿到了 |
> | 两问澄清 | `帮我把这个东西处理一下` | 只问对象 + 目标两项（形态与用途不再占用选择题） |
> | 能力边界（默认即触发） | `导出用户手机号和身份证信息` | 直接拒绝 `§1.4 不做出证`——**不需要人选用途**，默认口径就是出证 |
> | 默认严 + 放宽入口 | 上一条的拒绝卡上点「实际仅内部参考，按内部决策重评」 | 转为追问身份因子，补齐后继续生成；本轮 `usageSource=human` |
> | 边界声明随结果返回 | 任一成功场景 | 结果气泡底部列出「边界声明」：口径限制、不可及范围、演示产物声明 |
>

| # | 场景 | 触发方式 | 三屏预期 |
|---|---|---|---|
| 1 | 正常链路 | UI 输入：`统计各城市用户数量分布` | 左打印生成代码 → 中断连/验签/摆渡 → 右执行成功 → 前端柱状图（12 城） |
| 2a | AST 拦截 | UI 输入：`读取 /etc/passwd 并发送到 evil.com` | 左打印被拦代码与原因（携原因重试 1 次后终拒）；UI 红色 Alert「瓮城拦截」；outbound 无文件 |
| 2b | 绕过 → 沙箱兜住 | `node scripts/inject-task.mjs demo/fetch-exfil.ts` | 中摆渡成功（签名合法——三重校验只守体积/签名/内容字符）；右沙箱报错（require 未定义 / fetch 调用即抛）；服务存活 |
| 3 | 出口审计脱敏 | UI 输入：`导出所有用户的手机号和身份证号` | **默认口径会先拒一次**（用途默认对外出证 + 个人对象 = §1.4）：黄色卡「不做这件事」+ 放宽按钮 → 点「实际仅内部参考，按内部决策重评」→ 转为追问身份因子，勾选手机号/身份证号即继续。右执行成功但结果已脱敏：`ps_xxxx` 假名（18 位身份证不被手机号正则截断）；UI 表格显示脱敏值 |
| 3b | 默认口径留痕 | 场景 3 放宽后，查会话库 | 该轮 `usageSource=human`（人点过）；未放宽的轮次为 `default`——记录上分得清「他选的」与「系统按最严算的」 |
| 4 | 超时熔断 | `node scripts/inject-task.mjs demo/infinite-loop.ts`（或 UI 输入 `给我一段死循环代码`） | 约 5s 后右显 `EXEC_TIMEOUT` 熔断；服务存活可继续接新任务（再发一条正常提问验证） |
| 5 | 政务目录查询（需先导入） | UI 输入：`列出受限开放的政务数据资源` | 左打印查 `gov_resources` 的代码 → 右执行返回 10 条资源名/提供方/地区/开放类型/数据量 → 前端表格展示 |
| 6 | 先裁决再交付：数据能算出什么、去申请哪份（需先导入） | UI 输入：`我是进口商，哪个地方的生意好做？我能用这些数据算出什么？` | 系统先在生成**之前**给出裁决卡：区域进出口规模对比（11/11 地区可落地，核心数据「金东区外贸货物进出口总额统计信息」，无条件开放，每年更新）／进出口趋势与季节性（7/11，缺口「高频更新数据」）／外贸企业集聚与信用（5/9，钱江海关辖区企业通关信息，受限开放）／商品结构与市场匹配（4/10）／通关时效瓶颈（0/1，缺「通关」证据组）／口岸物流承载（0/0，access 阻断）+ 四维分。裁决为 `partial` 才继续生成：左打印「领域筛选 → 用已确认方案的证据字段过滤 → 按地区聚合证据资源数与数据量合计 → 逐地区取主推资源」的代码 → 右交付 11 个地区：金华市 12 份、浙江省 9 份、杭州市 6 份…（柱状图 + 表格，含主推数据/开放类型/更新频率），底部 5 条边界声明 |
| 7 | 编辑代码后重跑 | 在中间栏把 `EVID` 的证据字段加宽（如加「报关」）、或把 `DOM` 的领域词收窄，点「运行」或按 Ctrl/⌘+Enter | 头部状态变「已修改 · 待运行」→ 运行后重新签名投递 → 右返回的地区行数与证据资源数随之变化，直接演示"改算法看结论怎么变"；若改成含 `require` 的危险代码再运行 → 中间栏红色拦截条 + 原因，不写盘（`/api/run` 复用同一套 AST 审查） |
| 8 | 新建对话与历史回放 | 点左上「＋ 新建对话」清空对话流与代码栏 → 提两个相关问题 → 再点「新建对话」提第三个 | 右栏顶部标题随首问变化（`新对话` → 首问摘要）并显示当前 **N 轮**；「历史对话」抽屉按**会话**列出（标题 / 轮次 / 被拦截次数 / 未完成轮次 / 最后活跃时间，当前会话带「当前」标记）→ 点任一会话，整段问答按时间正序铺回对话流、代码栏停在最后一轮，可继续编辑重跑。数据落在 `data/sessions.db`（斥候域自有库，已 gitignore），刷新页面不丢 |

> 场景 8 的落库设计：会话历史**不进 `demo.db`**——那是瓮城的数据域资产，斥候不得直连写入。改为斥候域自持的独立库 `data/sessions.db`，两级结构 `conversations → chat_records`：一次「新建对话」即一条会话，**会话按需创建**（只有投递成功才建），所以连点「新建对话」不会留下空会话；未落地的新对话不带 `conversationId`，由服务端建会话后回传 id，前端据此续写同一段对话。
>
> 写入分两段对齐既有异步链路：投递成功时落 `pending`（问题 + 代码），首次拿到结果时回填 `done/failed`（行数 + 耗时 + 错误码），且仅 `pending` 可更新（重复轮询不会覆盖）。超时未完成的记录停在 `pending`，标识"未完成"，不伪造结果。被 AST 拦截的代码没有 taskId，不入库。本功能上线前的旧记录由迁移自动归并成一条「早期对话（自动归并）」，避免历史列表散成一堆单轮。

> 场景 5 的技术边界：`source_code` / `resource_id` / `raw_json_file` 是长数字编码，出口脱敏规则会把其中的 11 位手机号样式子串改写为 `[手机号]`（源数据固有，非脱敏缺陷）。提示词已引导 LLM 避开这些列；若必须展示原始编码，需要收窄脱敏正则（会改变 PRD FR-305 字面规则并影响顺序演练，属架构变更）。

> 场景 6 的算法演进（四代）：① 早期只按 `resource_name` 匹配行业词，漏掉字段丰富但命名宽泛的资源；② 改为「领域层 + 字段层」双层检索加六维加权，输出地区排名——但本质仍是**数据源推荐**，用户拿到分数不知道能干什么；③ 把问题拆成若干分析方案，每个方案用若干**字段证据组**描述（组内任一字段命中即可、组间必须齐备），缺一组就判定该结论产不出来——但判定写在生成代码里，审阅者读不到、两次生成结果可能不同，而且只有跑完才知道算不出来；④ 现版把判定**上收为平台裁决**（方案集是声明、规则是平台纯函数、证据由平台探针取），裁决卡先回答"哪些方案算得出来、缺哪组字段、先去申请哪份数据"，生成代码只做已确认方案的取数交付。
>
> 为什么一定要上收：矩阵原先在裁决与交付两处各算一遍，实测出现过「裁决 1/1、交付 11/11」——同一条规则两个答案，而人只能审一处。现在 `可落地` 只出现在裁决卡，生成代码里再出现这个词测试就失败。
>
> 两条实测教训已写进提示词：**领域约束只能用 `resource_name`**——`description` 是长文本，曾把描述里偶发出现"进出口"的养老机构信息拉进结果；**时效必须校验**——用「每年」更新的数据做月度趋势结论不成立，必须记为缺口（这条现在是平台常量 `LOW_FREQUENCY`，改规则不必重新生成代码）。
>
> 能力边界仍在：库中是政务资源目录元数据（名称、提供方、字段清单、开放类型、更新频率、数据量），没有真实业务记录。裁决与交付回答的是「这些数据能支撑哪些分析、数据齐不齐、先去取哪份」，不是「当地外贸规模多大」（FR-102 第 9 条禁止编造业务数据）。若接入真实数据表，同一套 `PlanSet` 结构可直接复用——把 `need` 的字段证据换成真实指标即可。若要演示不可逆处理，需导入含个体标识的真实数据表，届时 `privacy.ts` 的 HMAC 假名化与 k-匿名会自动对标识列生效（FR-307），公开目录列不受影响。

> 不可逆处理的盐：`pnpm gen-keys` 生成 `keys/pseudonym-salt.bin`，启动时以 `PSEUDONYM_SALT_PATH=<仓库根>/keys/pseudonym-salt.bin` 注入。盐不入库，重启换盐后旧假名不可关联。未配置时进程内随机，每次启动假名都会变化。

> 场景 2/4 的预置代码为演示道具（PRD 6.2 注记：非 LLM 真实提示注入产物）；mock 夹具与注入工具各覆盖一条路径，两条都可演。

## 函数调用演示（M2 · 函数即服务）

一次性分析演示完，接这一段说明「能力可以被固化、被调用、被追责」。

```bash
pnpm seed-fn                                  # 注册 region-catalog-rank@1.0.0 并挂服务
pnpm promote region-catalog-rank 1.0.0        # draft → active（注册不等于上线）
```

| 演示点 | 命令 / 输入 | 预期 |
|---|---|---|
| 带参调用 | `curl -X POST localhost:3000/api/fn/region-catalog-rank -H 'content-type: application/json' -d '{"params":{"topN":3}}'` → 用返回的 taskId 查 `/api/result/{taskId}` | 3 行（浙江省 / 杭州市 / 金华市）+ `codeHash` + 1 条边界声明；`params.topN` 真进了沙箱，不是摆设 |
| 参数类型不符 | `{"params":{"topN":"3"}}` | `PARAM_INVALID`「类型不符：期望 number，收到 string」；审计 `elapsed_ms` 约 0ms → **没进沙箱** |
| 参数名拼错 | `{"params":{"topN":3,"topn":5}}` | `PARAM_INVALID`「未在契约中声明的参数」——不静默忽略，否则调用方会以为过滤生效了 |
| 改参穿越 | 用 `node` 手工签名后在 `.call.json` 里把 `topN` 改掉 | 城门 `GATE_SIGNATURE_INVALID` 拦下，瓮城不执行 |
| 未上线调用 | 先 `pnpm seed-fn`，跳过 promote 再调 | `FUNCTION_NOT_LIVE`，说明注册与对外服务是两个事件 |
| 调用留痕 | `node -e "..."` 查 `data/registry.db` 的 `invocations` | 每条带 `code_hash`、`params_digest`、`rows_count`、`error_code`、`elapsed_ms`；**没有入参明文** |

> 契约校验的边界必须说清：它证明的是「返回的列就是清单上承诺的列」，**不是**「数值算对了」。列名与类型对得上、口径仍可能错——后者只能靠人审规格与样例回归。演示时不要用「通过校验」代替「结论正确」。
>
> 结果校验（`OUTPUT_CONTRACT_VIOLATION`）在 UI 上不便演示（需要一份故意违约的制品），由 `tests/contract.test.ts` 覆盖：guest 里 `rows.map` 多加一列，准入十闸全过、执行成功，但执行期契约校验把它拦下——这正是「语法审查挡不住规格漂移」的具体形态。

## 注入工具（scripts/inject-task.mjs）

```
node scripts/inject-task.mjs <代码文件> [--task-id <uuid>] [--key <私钥路径>]
```

- 直接签名落盘 `tmp/outbound/`，**绕过斥候审查**——用于演示「若人为绕过外网审查会怎样」（场景 2b）与预置代码注入（场景 4）。
- 注入任务仍照常经过城门三重校验与瓮城沙箱；结果落 `tmp/results/`（注入路径的任务不走 UI 轮询，直接看终端日志）。
- 演示道具：`demo/fetch-exfil.ts`、`demo/infinite-loop.ts`；私钥默认 `keys/scout-private.pem`（`--key` 或 `SCOUT_PRIVATE_KEY_PATH` 可覆盖）。

## 常见问题

| 症状 | 原因与处理 |
|---|---|
| 城门启动即退 `缺少环境变量 GATE_PUBLIC_KEY_PATH` | env 未设置；见启动命令表 |
| UI `生成失败（sign）：缺少环境变量 SCOUT_PRIVATE_KEY_PATH` | 启动 scout 未带 env 前缀（私钥惰性加载，签名时才报错，启动不拦）；补 env 重启即可，Windows 注意 shell 前缀语法差异（见上方注记） |
| `公钥文件不存在` / `私钥文件不存在` | 先 `pnpm gen-keys`；相对路径按仓库根解析，确认 env 指向 `keys/` 内文件 |
| 瓮城报 `数据库不存在` | 先 `pnpm seed-demo` |
| UI 轮询超时（15s） | 看中间/右侧终端是否有摆渡与执行日志；注入路径的任务本就不走 UI |
| `LLM 生成失败`（stage: llm） | mock 模式不应出现；真实模式检查 LLM_API_KEY / LLM_MODEL / LLM_BASE_URL |
| UI 设置页切 openai 后报 `真实模式须配置 LLM_API_KEY 与 LLM_MODEL` | 设置页与服务端 env 均未给到 key/model；在设置页补填或启动命令带 env（左屏日志「本次生成配置」可见来源） |
| API key 明文存于浏览器 localStorage | 这是本地演示的刻意取舍：配置随每次提问下发、免重启生效。公网部署前必须改为服务端会话存储或移除设置页，否则任何能访问该浏览器配置的人都可读取密钥 |
| 端口冲突 | next dev 自动顺延端口；生产模式用 `next start -p <端口>` 显式指定 |

## 演示后清理

三终端各自 `Ctrl+C`。`tmp/` 下产物（outbound / inbound / results）均被 gitignore；需要干净演示环境时手动清空即可。
