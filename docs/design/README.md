# 哈罗记忆库设计文档

[插件使用说明](../../README.md)　·　**v3.1.4**　·　[双马尾联动](workflow.md#314-双马尾联动)　·　三红 **2.1.0.2-haro**

这套文档说明如何展示、记录和使用记忆。截图沿用 [v3.0.2](https://github.com/bbs412006/st-epistemic-graph-rag/commit/6a8d50339d5892cbd7022ff7b1f1b7c9147c2148) 的虚构聊天「雾港来信」。下图依次是角色记忆、双向关系和已兑现约定，点击可看原图。

<p>
  <a href="images/memories.webp"><img src="images/memories.webp" width="228" alt="沈星的记忆列表"></a>
  <a href="images/relations.webp"><img src="images/relations.webp" width="228" alt="以林舟为中心的关系图"></a>
  <a href="images/promises.webp"><img src="images/promises.webp" width="228" alt="浅色主题的约定与已兑现印章"></a>
</p>

## 查阅入口

| 想确认的问题 | 对应文档 |
| --- | --- |
| 身份什么时候揭晓，谁知道哪一版，怎样查阅角色档案和原楼？ | [3.0 角色引擎与验收](character-engine-3.0.md) |
| 主题、渐变、字体、边框和按钮怎样统一？手机上用多大尺寸？ | [界面与交互规范](interface.md) · [实测设计参数](design-tokens.json) |
| 调整正文提取、回填、三红归档或换页时，应修改哪个模块？ | [2.5 模块地图、旧档兼容与验收](refactor-2.5.md) |
| 精排何时请求模型，为什么候选没有全部选入？ | [2.4 召回分工和对照测试](refactor-2.4.md) · [精排排查](recovery.md#精排与预算) |
| 旧档两份图谱修订号相同却有差异时怎么办？ | [2.3.2 存档恢复与验证](qa-2.3.2.md) · [恢复步骤](recovery.md#同一修订的图谱不一致) |
| 向量等待如何调节，旧隐藏正则如何处理？ | [2.3.1 对照测试与升级](qa-2.3.1.md) · [设置排查](recovery.md#向量等待与旧设置) |
| 2.3 怎样处理缺失授权、错误引文、履约时间和评分误判？ | [2.1.0 报告复测与验收](qa-2.3.md) |
| 2.2 怎样调度任务、撤销旧写入并协调三红和 RUBY？ | [四阶段重构与验证](refactor-2.2.md) |
| 2.1 如何分配召回、建图、角色更新和评分？升级后旧档怎么办？ | [模块分工与升级验证](refactor-2.1.md) |
| 主角更新什么，NPC 何时建档，谁能知道哪些事实？ | [人物档案、角色记忆与知情矩阵](characters.md) |
| 为什么屏幕上会有两条方向相反的弧线？怎样回看和编辑？ | [关系图与单向关系](relations.md) |
| 开场、内联建图、补抽、三红归档和 RUBY 谁先执行？哪些步骤要调用模型？ | [后台流程与模型分工](workflow.md) · [交互流程图](workflow.html) |
| 一楼失败后会不会重复请求？如何处理旧告警、切换候选和本机写入失败？ | [回填、恢复与日志诊断](recovery.md) |

## 设计稿如何查看

**交互流程图**　下载或在浏览器打开 [workflow.html](workflow.html)。八个场景各有一个条件开关，可以对照收到首条回复前后、快骰与盲抽、群像精排、手动保护、归档查漏、回填恢复、世界背景及切换候选的差异。示例仅用于解释流程。

**记忆中心与关系图**　[预览生成器](preview.cjs)复用[浏览器回归场景](../../test/browser_170.cjs)和插件自身的代码、字体、样式与图形。在仓库根目录运行以下命令，输出 `dist/design/Haro-Design.html`。

```sh
node docs/design/preview.cjs
```

生成环境需有 Git、Node.js、Playwright 和 Chromium。可用 `CHROMIUM_PATH` 指定浏览器。生成的 HTML 自带运行资源，浏览器可离线打开。页面第一次打开进入「记忆」，关闭面板后可从五个入口再次进入。示例用内存存储，刷新重置，禁用网络请求。不要在示例中输入凭据或导入私人存档。

| 试一试 | 应当看到 |
| --- | --- |
| 在沈星的记忆里打开排序 | 默认按召回次数降序，同为 7 次的第 55 楼排在第 37 楼之前 |
| 进入「角色档案」 | 在同一处核对身份、势力、伤势、物品、小名/外号与专长，按字段编辑并查看原句，归档/删除与合并也在卡内完成 |
| 进入「事实详情」 | 北港停航仅供旁白参考，可以查看来源和修改授权。秘密没有证据时不授予角色 |
| 选择林舟，展开「职业与职务」 | 查看第 73 楼接任渡口主管的原句，核对修改保护与旧档只读入口 |
| 在关系图里从最新回看到第 62 楼 | 沈星对林舟的态度从警惕回到好奇，林舟对沈星保持信赖。回到最新才能编辑 |
| 切换到柔光浅纸，再看「约定与伏笔」 | 已兑现的铜钥匙带绿色印章，重开后恢复待兑现状态 |

仓库保留可维护的文档、流程图、参数、十一张界面截图和预览生成器。完整交互稿在本地构建，避免把整份插件源码和字形再次提交进扩展。示例手动锁定了沈星且未挂接真实世界书，以便复现相同画面。正式版默认值见 [runtime_config.js](../../runtime_config.js) 的 `defaultSettings`。

## 和早期设计稿的差异

- 统一界面沿用第二版的灯塔、主题和渐变。取消经典版、布局开关和主题搜索，按现有组件测量数值。移动端补充宿主抽屉按钮换行、悬浮球避让和提示栏布局。
- 主角使用实际姓名，固定在同一角色栏首位。独立关系图样稿并入实际矩阵，示例使用真实的单向修订、游离分组和楼层回看。
- 后台草案改为现有执行条件。区分前台与后台、建图与分析、自动归档与回填、成功提取与成功保存。补入 P35 原生盲抽隔离和回填覆盖之后的告警清理。

## 维护与复查

1. 更新产品时对照版本和基线提交。预览生成器按根目录插件脚本、样式和清单的最近提交标识基线。只更新文档不改变插件版本。
2. 默认命令生成离线稿，并核对 320、390、1024 px 下的关键交互、设计参数和流程图分支。通过 `HARO_DESIGN_WRITE=1 node docs/design/preview.cjs` 可刷新参数与 390 px 截图。提交前逐张比较，尤其留意字体回退、正文截断和意外焦点框。
3. 按改动范围运行对应测试。P36 使用升级前后的 1.6.0.18-haro 文件。P35 使用 1.5.1.16 作者原件和生成稿。未提供文件时，仅运行不依赖文件的部分。

```sh
node --test test/verify_170_persona.mjs test/verify_170_relations.mjs test/verify_170_relation_branches.mjs test/verify_184_relation_geometry.mjs
npm run test:220
npm run test:200
npm run test:202
npm run test:203
HARO_16018_SOURCE="/old/TRANS-AM-v1.6.0.18-haro.json" HARO_16018_PRESET="/new/TRANS-AM-v1.6.0.18-haro.json" npm run test:203
HARO_16018_PRESET="/new/TRANS-AM-v1.6.0.18-haro.json" npm run test:201
npm run test:250
npm run benchmark:backfill
npm run test:240
npm run test:browser
HARO_AUTHOR_PRESET="/path/TRANS-AM-v1.5.1.16.json" HARO_15116_PRESET="/path/TRANS-AM-v1.5.1.16-haro.json" npm run test:201
```

浏览器检查覆盖离线宿主下的触控和桌面操作。安卓 TauriTavern 真机的软键盘、返回键、应用切后台与恢复，以及真实模型和独立 RUBY 服务的表现，需在相应环境中另外验证。
