# 阮阮正式会话分组

支持原生分组接口的 Codex 运行时可以把持久人物会话归入「阮阮」。在微信桥接和 Codex 运行时的用户服务环境中同时设置 `WCB_THREAD_SECTIONS=1`，等待在途任务结束后更新服务。请先确认 Codex 支持 `threadSection/list`、`threadSection/create` 和 `thread/section/move`。

新建、续接与重置后的正式会话复用现有分组。审稿、后台评估和临时会话保留自己的生命周期。后台核对实例的工作目录、人物标题和当前会话引用，在启动和后续轮次结束后补归类。元数据请求失败时继续处理回复，并写入实例数据目录的 `thread-sections.json`。

若聊天运行时与客户端使用不同的 Codex 存储，可显式设置 `WCB_THREAD_SECTION_HOME` 或 `WCB_THREAD_SECTION_SQLITE_HOME`，把元数据发布到相应客户端存储。未设置时只处理运行时自身的存储。会话分组由原生接口保存，通过另一台客户端连接同一部署主机后刷新会话列表，可单独核对分组显示。
