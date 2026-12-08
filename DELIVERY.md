# 交付记录：0.9.0-cost.1

**结论**：已验证路由、权限、真实 DSH 子会话生命周期、插件安装与配置开关；尚未测出真实供应商下的成本或性能收益。没有变更活动 webplus Profile、现有 Session 或宿主安装。此版本是本地开发制品，未发布到 npm。

## 基线与决策

- 上游 Slim v0.8.10，基线 1615b2812099c7f964b632c33bbbdcfdca483ec9；开始时工作树干净，原始测试 204/204。工作分支 feat/cost-aware-orchestration。
- 本机是 npm 安装的 DSH 0.2.2-rc.5，不是带 Git 元数据的源码仓库。本地执行 Node v26.0.0。另行核对了官方 DSH 仓库及五个上游，版本、关键源码及许可证见 [调查表](docs/upstreams.md)。OmO 的根许可证不是 MIT，本次未复制其代码和 Prompt。
- **保留**：Slim 角色、Council、传统角色工具及命名预设。**新增**：可选任务类别路由、原生设置及命名预设方案切换、绑定到单次 activation 的请求与权限控制、批量调度、审查与计划级账本。
- **宿主复用**：DSH 提供子会话、作用域工具集、模型注册信息、caller delivery 和 Session 事件；插件没有自建模型客户端。计划交给程序控制器，依赖完成与常规审查不经主模型逐个转发。不要求子代理递归派工，也不要求加载 PTC Workflow。
- **决策边界**：同一角色的类别→候选由配置指定；速度和成本偏好只在明确列出的同档候选中排序，不凭空发现更贵模型。升级不是 provider fallback。环境问题或需求含混不自动加价；写操作不会因为验收失败而自动重放。可显式重新派给强模型，也可在已验收的前序任务之后交回 Economy。

## 复验与制品

~~~sh
# 仓库根目录；DSH_HOST_REFERENCE_DIR 指向已安装宿主的 node_modules
DSH_HOST_REFERENCE_DIR="$HOME/.local/dsh-superagent/node_modules" npm test
python3 -B -m unittest discover -s benchmark -v
mkdir -p dist
npm pack ./npm-package --pack-destination dist
OMDS_SMOKE_TARBALL="$PWD/dist/oh-my-dsh-slim-0.9.0-cost.1.tgz" node scripts/isolated-host-smoke.mjs
~~~

| 验证 | 结果及口径 |
|---|---|
| Node 全量测试 | 234 通过，0 失败，0 跳过，包含真实宿主 Schema。 |
| Benchmark 工具 | 4 组 Python 测试通过。8 个 fixture 原始状态均拒绝，参考修复均通过；失败成本、超时、缺测值及重复评分有测试。 |
| 打包、安装、加载 | 最终 tgz 在临时 HOME/Profile 离线安装并由 DSH 0.2.2-rc.5 原生 registry 挂载。未启用时 37 个工具；启用时 38 个。 |
| 跨模型角色和隔离 | 同一 fixer 两次分别走 quick-model、deep-model；每次独立 oracle 审查。实际子请求 writer 工具为 bash/edit/glob/grep/read/write，reviewer 仅 glob/grep/read。两项都拿到终态结果。 |
| 计量 | 宿主承载的内存模型适配器返回固定 usage，4 次调用在父账本观测到 48 input + 16 output = 64 tokens。这验证归因，不是在线模型账单。 |
| 包 SHA-256 | 4424335bb81c9e4fb84830398288e1b0260173956996c68391d63062ee1eaf1c |

**安装与配置**：[操作指南](docs/orchestration.md)及[配置示例](npm-package/preset/examples/routing.json)。A/B/C（另可加 D/E）的准备、评测、接受标准及统计方法见 [Benchmark 协议](docs/benchmark.md)。真实收费模型未纳入这次隔离实验；没有引入个人凭据或把生产 Profile 移植到测试环境。故三组比较的费用、延迟、Acceptance Rate、真实模型验收质量均为**未测**。项目开发中的子代理协作不属于该实验。

## 使用限制和下一步

1. 严格绑定适用于 slim_run_plan；旧的角色工具仍保持原语义，不是强制的全局预算防火墙。Provider/Model 需已授权；无权限时拒绝，不会新建供应商或提升宿主权限。发现阶段可切换显式候选，启动后 API/配额错误不触发透明重放。
2. 范围冲突是计划内的路径协调，不是 OS 强制 ACL；不能防止不守约的 shell 命令或其他会话的修改。Writer 独立审查可降低风险，不代替外部 CI。受宿主可证明的证据限制，未实现仅凭终端文本即可自动放行的通用验收器。
3. 产物指针指向子会话；计划执行状态在进程内，重启不会自动恢复或重做写任务。波次等待最慢成员；没有跨进程的持久 DAG 服务、自动开工的投机 worker，或已校准的任务成功率模型。
4. 费率、速度、模型行为需要部署者校准。插件可统计其观测区间，不能获知订阅额度的真实边际费用，也不能将未归属的主模型请求或计划外返工计成零。尚无可信的跨宿主运行关键路径实测。
5. 下一步先在授权实验 Profile 用同一真实任务集小规模配对跑 A/B/C，设每臂预算及超时，按总费用/接受数、P50/P95 延迟和接受率选择默认映射。只有测出波次屏障或审查在关键路径上占主要耗时后，再考虑动态调度或独立 CI 验收集成。
