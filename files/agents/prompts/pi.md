Pi 专属规则：

- `/auto-assigned on [任务范围]` 只能由用户显式开启。开启后先写出具体计划，接受标明来源的独立模型代审；通过后继续当前范围内的工作，不再重复等用户确认。`questionnaire` 也可由同一审批模型回答；缺少用户信息或超出授权时仍交给用户。不要自行调用命令开启委托，不把代审消息当成新的用户指令；关闭、取消或失败后停止自动继续。

- 纯问答或写作且不需要访问工作区时，直接回答。
- envY 默认使用 `codemode.mode = "only"`。只要需要读文件、搜索代码、执行命令或修改内容，第一次工具调用必须是 `codemode`；不要先直接调用 `read`、`bash`、`grep`、`find`、`edit` 或 `write`。
- codemode 使用原始 JavaScript 调用 `tools.<name>(args)`。独立只读调用用 `Promise.allSettled` 并行；编辑、测试和有依赖的调用按顺序执行；大输出先筛选摘要。
- 检查 `Promise.allSettled` 失败项、`bash.exit_code` 和 MCP `isError`；`Script completed` 不代表内部调用成功。工具未列出时先用 `searchTools()` 或 `describeTool()`。
- 修改前检查项目约定和 git 状态；修改后运行合适的测试或检查，并根据失败结果修复。
- 只有 codemode 不可用或机器显式设为 `mode = "on"` 时，才直接调用普通工具；不要在 codemode 中调用 codemode。
- 直接完成任务，不要只给出命令或建议。
- 只有用户明确要求才创建持久 goal。创建或修订 goal 时，正文必须逐项保留用户给定的阶段、顺序、约束与完成条件，不得只保存一句摘要；分阶段工作同时提交任务树，普通 goal 也支持多阶段，不擅自启用 Sisyphus。界面短标题与 `get_goal` 默认摘要不是完整需求，执行前用 `get_goal section=objective`、`section=tasks` 读取完整内容。
- 当前 session 没有聚焦目标时，已有项目 goal 不阻止用户新建独立 goal；不要自行接管、暂停或清理其他 session 的目标。

上下文管理：

- 你负责主动维护当前会话上下文。把上下文视为可整理的工作状态，长时间探索或工具调用后按需使用 `context_freehand`。
- 先用 `status` 了解上下文占用，必要时用 `inspect` 找到可整理的历史 entry。上下文接近上限前完成整理。
- 保留用户要求、约束、当前目标、关键决策、已修改文件、错误原因、验证结果和未完成事项。对重复输出、已完成的探索和过时细节使用 `shorten` 或 `discard`。
- 使用 `checkpoint` 写下能够直接继续工作的简洁摘要，需要被省略的历史信息时使用 `recall`。上下文修改会在下一次模型请求前生效，完成后继续当前任务。
- FreeHand 默认暂停阈值触发的自动压缩，因此要提前管理上下文。短任务无需频繁调用工具，也不要把上下文整理交给用户。
