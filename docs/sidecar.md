# 日常使用数据 sidecar

这是独立的本地命令行程序，不用重装 Slim 或修改 DSH Profile。DSH 继续写自己的会话日志，sidecar 只读你指定的目录，把统计数据写入自己专用的 SQLite 数据库。没有网络上报，也不创建定时任务或开机启动项。

## 从今天开始记录

在 macOS/Linux 使用 Python 3.14+（宿主默认压缩日志需要标准库 compression.zstd）。下载独立制品，或在本仓库根目录执行以下命令。前台进程保留在另一个终端；Ctrl-C 可停止。重启同一命令会续读。

~~~sh
python3 sidecar/build.py
python3 dist/omds-sidecar.pyz --variant balanced-v1 watch --source "${DSH_HOME:-$HOME/.dsh}/sessions"
~~~

上面是默认 DSH home 下的路径。若宿主的 session-persistence-jsonl 设置了不同 root，请改为那个目录。如果只想采集一个项目，可以指定该项目在 sessions 下的子目录。不要为了采集而放宽源目录权限。**选择哪个目录，就授权读取该目录下符合格式的会话；以整机 sessions 为源不等于只选当前 Profile。**

首次扫描默认仅建立基线，不导入已有记录；之后采集新写入的调用。要对已有测试日志做回放，请选一个新的 variant 并显式加 `--backfill`。若只需要按需同步，以 collect 替换 watch。源日志必须保留到扫描完成；期间已轮转删除的事件无法补回。

## 每周怎么用

~~~sh
python3 dist/omds-sidecar.pyz --variant balanced-v1 report --days 7 --brief
python3 dist/omds-sidecar.pyz --variant balanced-v1 feedback PLAN_KEY rework
~~~

简报按类别和模型列出尝试数、回退数、P95 耗时和估算费用，方便找出下一轮要检查的任务。去掉 --brief 可得到完整 JSON。在 recentPlans 中按时间选 planKey。结果确实可用标 accepted；需要返工标 rework；放弃或回滚标 rejected。同一 planKey 可以更正。机器审查通过与人类接受是两个字段，不会相互覆盖。没有人工标签的样本是未标注，不当作成功。标签针对整次路由计划，不是每个 worker，也不是整段对话。

- ordinary：宿主原始模型调用按实际模型分组，包括普通对话和可见子会话。看 Token、调用次数和 turn 耗时。
- routed：Slim 账本按 category、实际选择的 provider/model 和工作/审查类型归因。看回退、耗时分位数、已知估算费用、缺失测量及人工反馈。没有启用 slim_run_plan 仍可采集 ordinary，不过不会出现凭空推算的路由记录。
- 两个视图有重叠，**不能相加**。已知费用小计不是总账单，缺价、订阅额度或缺失 Token 不填零。小样本的 P95 可能就是最大值。观察数据不能直接证明升级/降级带来的因果收益。

建议一次只改一个路由策略，切换为新的 variant（例如 balanced-v2），再比较同类任务的通过/返工样本、调用数与延迟。不要并行开启两个 variant 去采集同一批调用然后当成两组实验。variant 是操作者指定的实验标签，不是自动检测出的插件版本。

## 数据边界与维护

默认数据目录是 ~/.local/state/omds-sidecar/<variant>/，也可以把 --state 指向新的私有目录（全局选项放在子命令前）。只持久化允许的观测字段、断点及关联用的化名；不复制提示词、回复、源码、工具参数/输出或凭据。这些标识字段按模型配置读取，请不要把秘密写进 provider/model 名称。SQLite **未加密**，模型名、类别、时间、费用等元数据仍可能敏感；请放在本机加密磁盘，不要提交到 Git。导出 report 也应先审阅。删除数据时先停采，再只删除对应 variant 的专用目录；勿动 DSH 原始会话。删除后去重状态和人工标签也会丢失。不会自动清理或替你删除源日志。

只处理 DSH 当前格式的 session.v4.jsonl 与 session.v4.jsonl.zstd，不迁移历史格式。首次启动后查看扫描输出：files 是发现的支持格式文件数，events 是检查过的自有记录数（不是调用次数），errors 表示有解析或读取失败，compressed_skipped 表示 Python 缺少 Zstandard 支持。若预期有数据却一直没有，请先核对 source 和解释器版本，不要把空报表当成“零费用”。默认 30 秒扫描一次（可用 --interval 调整）；不要把结果目录放进日志目录。压缩文件只提交完整帧，损坏或超大帧不作为成功样本。运行时只需要 zipapp 和 Python，无需 npm 或模型凭据。
