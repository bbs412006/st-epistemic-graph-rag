# 哈啰 2.2.0 的四阶段重构

[设计目录](README.md) · [游玩流程](workflow.md) · [角色与知情](characters.md) · [回填与恢复](recovery.md) · [2.1 记录](refactor-2.1.md)

本次从 `dev 338144c` 的 2.1.0 继续。保留现有图谱、聊天标识和扩展入口。三红仍用 TRANS-AM 1.6.0.18-haro（P36）的文件名，新修订稿替换其中可识别的两段调度代码。RUBY 3.1.2-haro.7 可选。

## 第一阶段　分清当轮输入与结果

| 环节 | 依据 | 能改变的数据 |
| --- | --- | --- |
| 选开场 | 已选中的开场、是否收到真实回复 | 仅浏览不建立记忆。新局空图首发免召回。首条有效回复到达后才处理开场和本轮 |
| 召回与请求 | 聊天、当楼主角、发言人、配对输入、候选、用户与助手正文指纹 | 保存当轮候选和预算。核实最终请求后还要等有效回复，才能累计召回次数 |
| 建图 | 已确认正文、内联增量、必要时使用的建图副接口 | 事实、来源、知情证据、人物变化、单向关系和约定 |
| 评分 | 本轮检索快照、实际请求回执、对应回复 | 评分可供查阅。符合反馈条件时才允许调整检索权重，撤回楼层时撤回相应反馈 |

这些判断分别在[当轮身份](../../turn_identity.js)、[来源核对](../../turn_source.js)、[召回回执](../../recall_receipts.js)、[图谱增量](../../graph_ingest.js)和[评分反馈](../../recall_feedback.js)中执行。主角延用 2.1 的规则，基本档案和单向关系随分支更新，个人知情只保留旧档只读记录。

## 第二阶段　统一任务和图谱写入

[入口](../../index.js)负责连接模块并注册拦截器。[宿主事件](../../host_events.js)接收聊天与生成事件。[运行状态](../../runtime_state.js)按聊天、任务、图谱、界面分组。跨层通知通过入口设置的回调传递。图谱模块不导入面板或酒馆事件。

1. [任务登记](../../task_registry.js)记录排队和执行中的任务。手动回填、单人补缺、批量评分和向量重建在启动前再次检查占用，避免两个点击通过同一次空闲检查。
2. [调度](../../task_scheduler.js)优先处理建图，再排档案、评分或结晶、向量。连续有任务时每第四次选最早入队者。已开始的调用按自身期限结束。[生命周期](../../turn_lifecycle.js)处理暂停、超时、取消、唤醒及切聊失效。
3. [写入](../../graph_commit.js)按聊天和会话代次串行提交。对分离的候选图谱，保存前后检查来源、图谱版本和分支。保存期间失效时在同一写入队列内尝试恢复原图。前台在保存期读取上次已发布的版本。宿主备份单独合并与确认。
4. [本机存储](../../db_store.js)按读到的修订检查写入冲突，冲突时保留原存档。数据库打开、未提交事务和回填读取总结书有等待上限。无法确认的提交不会凭超时直接判成功。
5. [分支对齐](../../branch_sync.js)与[图谱恢复](../../branch_recovery.js)处理改文、换页、删楼和重开。即使切走后又回到同名聊天，旧队列中的写入也需要重新核验。

[恢复任务](../../task_recovery.js)按图谱中保存的来源、覆盖记录和失败状态处理缺口。同一标签页另存短期中断提示，只记阶段、楼号和开始时间。它不会重放模型请求。已关闭的标签页、手机系统回收和手动清理存储可能丢失这部分提示。

## 第三阶段　拆开业务模块

| 职责 | 实现位置 | 边界 |
| --- | --- | --- |
| 发送和召回 | [准备](../../writing_turn.js)、[检索](../../recall_engine.js)、[提示](../../memory_prompt.js)、[出站](../../request_delivery.js) | 每轮核对可见版本。等待向量时图谱变化则重新做本地核验。出站复核已选事实和授权 |
| 事实与知情 | [补抽](../../graph_extraction.js)、[写入](../../fact_writer.js)、[授予](../../knowledge_engine.js)、[当前状态](../../state_history.js) | 事实存在、角色知情和这条事实当前有效分别判断。传闻沿用该人的获知版本 |
| 场景和旁白 | [历史可见范围](../../scene_visibility.js)、[背景](../../world_visibility.js) | 限制角色可见历史。公开背景仍须满足原文、有效性、相关性和预算条件 |
| 角色 | [当轮核对](../../role_turn.js)、[NPC 档案](../../role_profiles.js)、[主角档案](../../role_engine.js)、[单向关系](../../role_relations.js)、[世界书](../../profile_tasks.js) | 手改字段受保护。能唯一归属的明确状态可补充人物档案。仅加入人物档案不会授予事实知情 |
| 分析 | [评分任务](../../judge_queue.js)、[权重与结晶](../../memory_learning.js)、[分析快照](../../analysis_snapshot.js) | 评分使用记忆分析连接。分析建议不写入事实。服务切换后旧材料不能自动改投新连接 |
| 回填 | [来源分类](../../backfill.js)、[执行](../../backfill_tasks.js)、[单人补缺](../../npc_repair.js) | 智能回填重新检查原文、选项、批次及已有覆盖。仅原文完整核验后才从该来源补档。撤销时按来源移除 NPC 自动修订，保留同楼手改。单人补缺只补所选 NPC 的记忆 |
| 兼容与持久化 | [图谱接口](../../long_term_graph_rag.js)、[读写结构](../../graph_snapshot.js)、[载入](../../graph_sync.js) | 兼容旧调用。旧图符合迁移条件时先保留升级副本，再载入并核对当前分支 |

## 第四阶段　三红、RUBY 与长聊天

- [联动接口](../../integration_bridge.js)公开 `capabilities.scopedTasks`。调用方先让 [prepareScope](../../task_readiness.js) 核对聊天、用途、范围、授权和候选。`ready` 表示可以读取已确认范围，`canRun` 还要求后台空闲。两者可能不同。
- [三红自动总结](../../transam_scoped.js)传入实际归档楼号列表，开始总结前重新对比批次。楼号、顺序或分支变化时放弃本次旧批次。旧预设仍可使用 `prepareAnalysis`。
- 写作分析只接收公开依据。新三红和 RUBY 共用一次分析占用，完成或失败后释放。旧三红已经标记自身忙碌时，RUBY 仍先核验图谱、权限和宿主状态，避免等待自己的任务。独立分析依照哈啰设置的公开、角色或导演权限。
- [分词复用](../../recall_lexicon.js)按角色知情集合隔离，词表或可见文本变化后重新分词。仅缓存不超过 1024 字符、128 个词的短文本。授权、来源、时间、排序和预算仍逐轮核对。

## 复现方法

在仓库根目录使用 Node.js 24。浏览器回归需要 Playwright 和 Chromium。下例中的文件和目录使用实际路径，输出路径需要尚未存在。升级器核验已知版本，无法确认的定制脚本保留原样。

```sh
export HARO_16018_SOURCE=/path/to/original/TRANS-AM-v1.6.0.18-haro.json
export HARO_16018_PRESET=/path/to/output/TRANS-AM-v1.6.0.18-haro.json
export RUBY_SCOPE_DIR=/path/to/output/RUBY
node tools/upgrade_transam_history.mjs "$HARO_16018_SOURCE" "$HARO_16018_PRESET"
node tools/upgrade_ruby_scope.mjs /path/to/RUBY-3.1.2-haro.6 "$RUBY_SCOPE_DIR"
npm run test:220
node --test --test-concurrency=4 --test-timeout=110000 test/verify_*.mjs
node test/verify_recall_quality.mjs --gate
npm run test:stress
npm run test:browser
node test/experience/run.mjs --haro . --ruby "$RUBY_SCOPE_DIR" --preset "$HARO_16018_PRESET"
node test/benchmark_send.cjs --samples 40
node test/benchmark_ui.cjs --samples 5
node docs/design/preview.cjs
```

[核心回归](../../test/verify_220_core.mjs)检查调度、超时、重载、档案、缓存及权限变化。[跨组件回归](../../test/verify_220_linked.mjs)需要上面两个输出路径才能实际加载三红的对应流程与 RUBY 引擎。缺少外部文件时，测试只覆盖可独立运行的部分。离线宿主与模拟响应不能验证真实服务商的结构化输出、计费、安卓系统回收和个人存档。
