# 图片生成通道

在人物实例的 `providers/image-generation.json` 中设置 `provider: "codex"`，并将 `codexRuntimeSocket` 指向专用图片运行时的套接字。这里的 `model` 负责调用 Codex 内置生图工具。选择原有图片 API 时，继续沿用本机 API 配置和密钥文件。[部署与凭据](DEPLOYMENT.md)

Codex 生图需要支持原生 `image_gen` 的完整 Codex 安装和登录环境。可按部署路径填充 [图片运行时服务模板](../systemd/ruanruan-image-runtime.service) 和 [资源限制](../systemd/wechat-image.slice)。用单独的 Codex 配置与数据目录启动图片运行时，首次验收时查看原生生成事件及实际文件。

背景和人物引用分别决定场景布置和角色身份。当前造型优先依据有来源的记忆匹配发型、发色。参考图缺少新造型时，保留人物面部特征并按确认的记忆生成新造型。删除的文件会被排除，`providers/appearance-corrections.json` 可以记录已核实的外貌来源纠正。

`captureMoment=now|recreated` 区分现拍与重现旧画面，`cameraMode` 支持 `auto`、`selfie`、`mirror_selfie`、`rear_camera`、`other_person` 和 `timer`。省略时由 `now + auto` 按场景选择。相册中的模式记录是生成请求的一部分。

文字回复和图片生成分开交付。旧图片任务保留原错误，人工发起符合条件的图片续接时，沿用原请求的目标和场景。
