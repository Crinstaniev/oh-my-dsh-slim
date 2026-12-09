# 用现有角色执行通用 Skill

主 Agent 选择角色，给出精确 Skill 名、目标、验收标准和最少的附加工具。子代理在自己的会话中先通过 DSH 原生 `skill` 加载指定的指令，再按指令独立执行多步工作。无需为每个 Skill 写适配器，也不需要新增角色、开启 Teams 或 Council。

| 可委派的角色 | Skill 任务的附加工具上限 |
|---|---|
| Explorer、Librarian、Oracle | read、glob、grep |
| Fixer、Designer | read、glob、grep、bash、write、edit |

## 配置与调用

在当前 Slim 设置卡中，启用要使用的角色并显式绑定父会话授权的 provider/model。普通委派仍可继承模型；结构化任务不能。旧执行员的模型绑定不会自动继承，已有角色的显式工具限制仍然生效。如果配置明确禁止 `skill`，结构化 Skill 任务也会被拒绝。升级后重启宿主并开新会话；Observer 仍停用，Council 不参与这种委派。

例如，主 Agent 调用 `subagent_fixer`，**只传**如下对象，不混入普通委派的 `prompt`、`description` 或路由字段：

~~~json
{
  "skillTask": {
    "skill": "model-convert",
    "goal": "使用已确认的输入目录和平台提交一次转换；缺少输入就报告，不猜测。",
    "acceptance": "返回服务确认的 Job ID 和提交状态；未验证产物前不宣称转换完成。",
    "allowedTools": ["read", "bash"]
  }
}
~~~

只读调查可改用 `subagent_explorer` 等角色并缩小工具集合。同样的接口可用于其他已安装且允许模型调用的 Skill。目录中缺失、只限手动触发、缺少依赖或所需工具未获准时，报告缺口，不让主模型兜底。纯远端机器操作见 [Fixer 自主 Relay 任务](delegation.md)。

## 授权与边界

- 附加工具取任务卡、角色上限、角色策略及父子会话实际准入的交集。不能另选 Skill、调用 MCP、委派其他角色或使用无限制的 PTC。写入或运行命令要求原生后端提供受限沙箱；不能提升沙箱权限。
- 默认在父会话请求一次原生审批。审批不可用且没有匹配的常设授权时，不创建 Worker。模型绑定并不代表授权。
- 重复使用时，操作者可以在 DSH 原生插件设置的 `skillGrants` 中登记精确 Skill 名、绝对工作目录、指令指纹和最大附加工具集合。只读取原生用户设置，不从项目文件、Skill 指令或历史 JSON 导入授权。删除授权可阻止此后的工具调用，不会回滚已发生的作用。

~~~yaml
skillGrants:
  some-installed-skill:
    workspace: /absolute/project/directory
    fingerprint: "<审批理由或拒绝诊断给出的 64 位十六进制指纹>"
    tools: [read, glob]
~~~

指纹绑定指令及其来源，**不签署整个脚本或依赖树**。Bash 授权允许沙箱内的通用前台命令，并不是命令、文件或网络白名单。只为独立审阅过、他人不可随意修改的 Skill 和依赖授予这样的权限；不要在任务卡中放凭据。

## 回执与长任务

本次委派最多等待 10 分钟。回执分别给出角色/子会话 ID、provider/model、是否实际加载 Skill、原生工具结算记录和 Worker 报告，且 `retry:false`。Worker 结束不证明远端业务完成。转换或推理任务应先**提交一次，返回已提交和服务端 Job/Run ID**；后续查询或下载用同一 ID，不自动重提。若超时或未收到 ID，先核实已有作业，不能推断提交失败。
