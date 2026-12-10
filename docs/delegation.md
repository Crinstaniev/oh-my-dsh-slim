# 用 Fixer 执行自主 Relay 任务

需要操作已登记机器时，主 Agent 把**一个范围**交给现有的 `subagent_fixer`，子代理在这个范围内自己决定每一步并连续执行，主 Agent 不逐步参与。不必启用 Teams、Council 或类别路由。Fixer 的普通代码任务不因此获得远端工具。

在当前 Slim 委派配置中启用 Fixer，显式选择父会话已授权的 provider/model。若该角色策略禁止原生 `relay_onboard`，则不能派发。升级后重启宿主、开新会话；原 Relay 角色的开关或模型绑定不会自动搬到 Fixer。

## 调用示例

在原生工具执行器中调用 `subagent_fixer`，**只传**如下对象（仅为示例）：

~~~json
{
  "relayTask": {
    "machines": ["build-box"],
    "actions": ["exec", "put", "get"],
    "goal": "查清编译失败原因并把日志取回本地",
    "acceptance": "给出失败原因和日志路径；远端未改动任何配置"
  }
}
~~~

`machines` 和 `actions` 是这次授权的边界：列出的机器别名和操作类型之外，子代理什么都做不了。`maxCalls` 限制远端调用次数，默认 20，上限 100。不传 `prompt`、`skillTask` 或模型覆盖。

子代理每一步调用自己的 `slim_relay_exec`，参数按操作类型精确填写：

| 操作 | 必填字段（另需 machine、purpose） | 边界 |
|---|---|---|
| exec | command，可选 timeoutMs（5000–600000 毫秒） | 一条单行命令；不得交互式占用共享会话 |
| put / get | local、remote | 两侧均为规范绝对文件路径，不得改传输模式或代用户确认 |

## 审批与回执

- 子代理在自己的会话里调用原生 `relay_onboard`。插件按**对话根**继承你已给出的信任、授权和精确允许，因此长信任期间不会逐步弹卡；未获信任的操作仍会弹确认卡，由子代理等待结果后继续。策略引擎的硬拒绝和会话 stdin 危害拦截不受信任影响。
- 子代理只能通过 `slim_relay_exec` 发起远端调用：模型自己直接调原生工具会被守卫拒绝。不支持机器登记、临时 SN/user、改凭据、Bash/SSH 回退。
- 回执一次性返回：角色、子会话 ID、固定模型、授权范围、实际调用次数、每次调用的动作/机器/阶段/是否成功、Worker 报告，且 `retry:false`。Worker 声称“成功”不能代替原生结果。
- 同一宿主插件实例内，相同机器别名的重叠任务会被拒绝，而非排队；此锁不覆盖其他宿主、直接调用或已脱离的远端进程。中断不表示远端回滚，请先核对状态。
- 有独立的本地调查或审查，先派给相应角色，再提交远端范围。主会话在较长或重复的工具调用后会得到一次派工提示；简单或相互依赖的步骤可以直接做。若策略要求的专员能力不可用，应报告缺口，不由主代理代做。


### 子代理拿到的命令规则

远端命令都在**同一个共享会话**里执行，等待 stdin 或永不返回的命令会吃掉后续命令。原生插件会直接拦截这些形态，因此子代理的提示词里已经写明：

| 规则 | 原因 |
|---|---|
| 过滤器（cat/head/tail/wc/sort/uniq/tee/tr/cut/grep/sed/awk）必须带文件参数，否则加 `< /dev/null` | 无文件参数会读会话 stdin |
| 不用 `tail -f` / `journalctl -f`，改用 `-n` | 没有返回点，占住共享会话 |
| 不用 `docker exec -i/-it/--interactive` | 把共享 stdin 交给容器 |
| 不用交互式程序（vi/less/top/watch/tmux…），改用非交互参数如 `top -b -n1` | 接管会话 |
| 不裸启解释器（python3/node/bash…），改用 `-c` / `-e` | 进入 REPL 吃掉后续命令 |
| 单条命令 < 2000 字符且不含换行 | 插件长度上限 |
| put/get 本机路径在 `$HOME` 或工作盘内；get 不直接写入 `$HOME`；远端路径在机器工作目录内 | 传输根目录策略 |
## 跨轮次续用（可选）

在 `relayTask` 中加 `"keepSession": true`，子会话在本次范围用完后保留，主 Agent 之后可以继续使用同一授权：

| 调用 | 作用 |
|---|---|
| `{"relayStatus":{"childId":"..."}}` | 查剩余额度、已用次数和授权范围 |
| `{"relayResume":{"childId":"...","goal":"...","acceptance":"..."}}` | 在**同一范围和剩余额度内**再派一轮 |
| `{"relayRevoke":{"childId":"..."}}` | 立即终止；之后任何调用都失败 |
| `{"relayExtend":{"childId":"...","maxCalls":100}}` | 提高这个会话的**总**调用预算 |

`goal` 和 `acceptance` 可以换；机器和操作类型**不能放宽**。只有发起授权的父会话能续聊、续额或撤销。撤销不会回滚已经在远端完成的操作。

### 预算

预算按**子会话**累计，不是每轮重置：一个 kept session 的所有轮次共用同一份额度。默认 50，硬上限 500。

用完后的两条路：

- `relayExtend` 抬高这个会话的总额（只能向上、不可超上限，每次提升都计数）
- `relayRevoke` 结束它，再发新的 `relayTask`（新子会话、新预算）

`relayExtend` 只对 kept session 有效；一次性任务用完即销毁，没有可提高的对象。额度耗尽时子代理和 `relayResume` 都会明确报错，不会静默继续。

`relayResume` 会唤醒已结束的子会话，让它在自己的会话里继续执行，并等这一轮结束后返回。续聊需要宿主的会话持久化与会话查询后端都可用——DSH 基础补丁默认把会话查询设为 `openAt: never`，需要在 profile 的 `cordis.patch.yml` 里打开它：

~~~yaml
- id: session-query-sqlite
  name: "@deepseek-ai/dsh-session-query-sqlite"
  config:
    path: !!js dshHomePath('profiles/<profile>/sessions.sqlite')
    openAt: startup
~~~

宿主无法恢复子会话时，`relayResume` 会明确报错而不会报告虚假成功——此时请直接发新的 `relayTask`。不加 `keepSession` 的普通范围在本次调用结束后即销毁，与之前行为一致。
