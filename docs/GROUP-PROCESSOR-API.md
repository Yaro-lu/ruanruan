# 按群接入独立处理程序

通用群网关把指定群的公开消息交给独立程序。处理程序自行选择模型、提示词和业务规则；普通私聊与其他群继续使用现有阮阮服务。本仓库提供通道接口，不包含特定群的群规、业务服务、账号或凭据。

## 启动入口

完成常规微信部署、账号与目标群核验后，编译源码并启动：

```bash
node dist-desktop/src/group-gateway/server.js SOCKET_PATH CREDENTIAL_FILE [ASSET_REGISTRY]
```

`SOCKET_PATH` 是本机 Unix Socket 路径。凭据文件是处理程序 ID 到独立随机凭据的 JSON 对象，每个凭据至少 32 字符；文件及 Socket 仅供运行用户访问。通过当前桌面管理入口的 `processor-route` 配置真实群 ID、处理程序 ID 与预期路由版本。存在在途消息、发送结果待核或有效处理租约时，切换返回 `ROOM_BUSY`，保留现状。

此入口需要部署者自行配置进程管理，不由安装向导默认启动。凭据和图片注册表存放在仓库外的私有配置目录。

## 协议

每行一个 JSON 请求，响应沿用请求的 `id`：

```json
{"protocolVersion":1,"id":1,"method":"session.open","params":{"processorId":"example-handler","token":"部署者生成的独立随机凭据"}}
```

每个连接先认证，之后只允许访问该处理程序被分配的群。

| 方法 | 用途 |
| --- | --- |
| `events.claim` / `events.renew` / `events.ack` | 领取、续期、确认事件；续期和确认携带 `leaseId` 与 `eventIds` |
| `rooms.get` / `rooms.members` | 查询被授权群的资料与成员 |
| `members.familiarity` | 返回来自已有公开互动的最小熟悉度信息，不读取其他人的私聊 |
| `history.read` | 读取被授权群的公开历史 |
| `capabilities.describe` | 查询当前群开放的能力及已注册图片资产 ID |
| `commands.submit` / `commands.get` | 提交允许的动作、查询交付结果 |

当前动作包括 `message.send` 与 `message.sendAsset`。文字请求可用 `mentionMemberId` 指定真实成员；图片动作仅使用预先注册的 `assetId`。注册表包含 `processorId`、`roomId`、本机文件路径及 SHA-256 摘要，网关核对内容与归属，不向业务接口暴露文件路径。

动作使用稳定请求 ID 去重。事件重投保留事件 ID，处理程序须保存自己的决定与请求 ID，再确认事件。命令提交成功表示已入队，只有实际微信回执核实后的 `succeeded` 才表示发送成功；`uncertain` 保留原任务核对，不重复提交一条新消息冒充重试。

## 接入边界

归属外部处理程序的消息在进入人物身份与记忆流程前分流。群读取可独立于人物睡眠状态运行。对外查询与发送都绑定群归属和路由版本，切换后的旧任务不能继续提交动作。

原生分享卡片使用 `content.type: "card"`，标题保存在 `card.title`；单纯的卡片标题不会自动转成普通文字。原生 @、引用和真正的群友文字分别保留。当前通道不提供任意媒体上传、读取服务器文件或移出成员的能力。

接入时先用模拟网关验证认证、群隔离、事件重投、稳定请求 ID 与回执处理，再由部署者在目标群验收实际收发。
