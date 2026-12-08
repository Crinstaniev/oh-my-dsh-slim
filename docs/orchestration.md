# 异构模型路由：安装与使用

这个分支改变的是委派方式，不是宿主的默认模型。未设置 routing 时，仍使用原有 Slim 角色、权限、设置卡和 Council。无需替换 DSH 宿主，也不需要让 Worker 继续派生子代理。

## 安装与试用

建议先用 Node 20+、DSH 0.2.2-rc.5 和全新测试 Profile。不要在运行中的生产 Profile 上试装。本文中的 dsh 指目标部署的 CLI；它不一定在 PATH 中。运行下列命令时保留测试环境变量，启动 GUI 时也要使用同一个测试 home/profile。

~~~sh
# 从源代码根目录执行，不使用当前活动 Profile
export DSH_HOME="$(mktemp -d)"
export OH_MY_DSH_SLIM_CONFIG="$DSH_HOME/routing.json"
cp npm-package/preset/examples/routing.json "$OH_MY_DSH_SLIM_CONFIG"
# 先把所有占位符改为测试环境已获授权的 provider/model，effort 也必须受目标模型支持。
dsh plugin --profile slim-lab add "$PWD"
~~~

也可以安装本地 tgz 的绝对路径。重新启动测试宿主，创建会话时选择 **极简角色委派**。测试 Profile 需要自己的合法 provider 配置及可用子模型授权，安装插件本身不会提供额度、模型或凭据。不要直接复制生产 Profile。默认安装对照和离线冒烟参见 [benchmark](benchmark.md)。

显式环境变量是最高优先级的只读配置源，适合复现，不适合同时用设置卡改参数。日常部署可以在 DSH 原生设置中维护 routing，或用 Slim 的用户 JSON 初始化空的设置层；已存在的非空设置不会被旧文件覆盖。配置生效后，Slim 设置卡提供 Economy / Balanced / Frontier 选择器；命名预设可以各自保存方案。删去 routing 或设置 {"enabled":false} 可关闭路由。若改变了插件文件，须重启宿主；开新会话不等于热加载。

**升级与回滚：** 保存脱敏后的 routing 文档、原始配置和旧 tarball/commit。在测试 Profile 用新包复验，再按部署方式替换旧版本。回滚时先关闭 routing，移除本分支包，重装上一个已验证包，恢复原配置并重启。CLI 管理的测试 Profile 可以执行 `dsh plugin --profile slim-lab remove oh-my-dsh-slim`；桌面托管 Profile 只能用其包管理器。卸载不删除已持久化的 Session 记录。不要将本地开发版推送到上游 npm 名下。

## 决定让谁做什么

Role 管职责和工具权限，Category 管工作类型，Profile 管实际请求参数。Economy / Balanced / Frontier 是**选择方案**，并不保证该方案中每个任务都跑同一档模型；最终费用应看选中的具体 profile。选择合适的类比切换 Persona 更可靠：常规修改交给 fixer/standard，难题仍给可写的 fixer，但选 deep 或 ultrabrain；不要为取得强模型而把实现派给只读 oracle。写操作显式提供相对于工作区的文件或目录范围。

例如，单个任务可提交这样的参数给 slim_run_plan（名称按本地配置调整）：

~~~json
{"tasks":[{"id":"map","goal":"定位配置读取的入口和调用关系，仅引用路径和符号","role":"explorer","category":"explore","risk":"low","readScope":["src"],"acceptance":"列出入口及一个调用者，指出对应源码路径"}]}
~~~

简单问题直接回答。普通实现可只派一个任务；大型任务才提交多项及 dependencies。独立任务在同一计划中声明，写范围重叠时串行。验收应描述可观察行为，而不是“做好”或“通过审查”。写任务要求 Worker 运行适用的编译/测试，保留命令、退出状态和证据位置；高风险语义要求独立审查。模型审查本身不是确定性证明。原始证据留在子会话/工作区，不把完整 Transcript 注入主上下文。

## 实现和边界

- **Policy**：routing.js 校验配置和授权候选、角色/类别限制及显式 fallback。不存在“随便借用父会话模型”的最后一步。不可用与执行失败是不同状态；后者不触发隐式 provider 切换。
- **Controller**：batch-controller.js 验证依赖图、调度无声明冲突的工作、阻塞失败下游并汇总结果。它是程序化 supervisor，不需要 Frontier 在每个节点后重新规划。收敛后可把有界后续工作转回 Economy。写范围是同一计划的协作约定，不是操作系统级隔离；其他会话、脚本和未声明的读写不在其锁定范围内。
- **Host adapter**：routed-plan.js 使用宿主子会话，routed-binding.js 维持一次 activation 的确切绑定；重用 Slim 的角色 Persona 和工具约束。使用 caller delivery 而非每次都通知 parent。计划调用期间不应反复查询状态。已中止的写操作不会被自动撤销。
- **Lead policy**：有 route 时按当前会话的实际 provider/model 匹配配置中的档位；无法匹配时不假定成本。没有为每个厂商复制一套 Persona，也未声称已校准某个模型家族的行为。
- **Ledger**：父 Session 的插件事件持久化路由与可获得的计量信息。用下列命令读取本地未压缩的 v4 Session 日志。输出中 null 是缺少证据而非免费。不配置价格也能使用路由；估价不是供应商账单。子会话时间不可简单相加冒充端到端时间。

~~~sh
node npm-package/preset/task-report.mjs /absolute/path/to/parent-session.jsonl
~~~

**普通角色故障排查（DSH 0.2.2-rc.5）：** 主会话收到 `started subagent` 只说明子会话已创建，不代表模型已回答。等待终态通知；若出现 `agent/request proposed … after step preparation fixed …`，对照子会话的 subagent/descriptor、assistant/message 的模型来源以及 turn/end 的失败原因。模型不同且没有 assistant/message，是准备阶段失败，不是 Worker 把任务做错，也不是 Council 未启用。升级本插件、重启宿主并派发新的子代理；不要指望续聊旧子代理可以换绑模型。不需要为此放开授权或更换主模型。先用一个只读小任务验证，再重新派发需要写文件的任务。

**如何解读结果：** completed 是执行结束，verified 表示额外的验收通过；两者不同。没有独立验收的只读结果不应算作用户接受。子代理自己报告通过不触发自动升级；只在启用了 retryCapability、独立审查给出能力不足的证据且任务可安全重放时，允许一次只读 Frontier 重试。已写过文件的任务必须重新规划。普通 writer 采用独立的 Economy 审查，高风险任务要求实际 Frontier 路由。若宿主没有不可篡改的测试命令及最终树证明，不把渲染后的 shell 文本当作确定性验收凭据。

**计量范围：** toolWallMs 是一次计划工具调用的墙钟时间，不含提交前规划和返回后主代理综合。byTier 的 activeModelMs 是各请求耗时之和，并非并行运行的墙钟。定价完整才有估算费用；订阅额度不折算为零元。若多个计划共享一个主模型请求，无法可靠分摊便标为未知。仅靠插件 ledger 无法得到完整会话的 Cost per Accepted Task；整题费用与接受率应使用 benchmark 的独立验收和全程账单。

**未覆盖的优化：** 当前没有跨宿主的全局并发限流、工作树隔离、强制模型家族专属 Prompt、学习型成功率预测或自动启动的推测执行。波次按最长剩余依赖链优先（假定单位工作量），同一波内等待最慢任务。该顺序不是实测关键路径，用于避免把长链头节点一直排在独立小任务之后。

不同宿主版本即使能加载原版 Slim，也未必提供 task routing 所需的 scoped provider 和 caller-delivery 契约；不应将旧版本的回归矩阵记作新路径实测。对断电或宿主重启没有自动重放：先看工作树、账本及子会话，重新定义剩余工作，避免再次执行已有副作用。
