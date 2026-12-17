# 阮阮提示词版本

简体中文 | [English](README.en.md)

| 版本 | 内容 |
| --- | --- |
| [阮阮V1](versions/V1/GENERATE.md) | 2026-11-09 重构前的完整原文备份；配套 [审稿提示词](versions/V1/REVIEW.md)。原文件摘要记录在 VERSION.json。 |
| [阮阮V2](versions/V2/GENERATE.md) | 按“显性/隐性需要 → 即刻情绪 → 背景心情 → 亲密关系 → 体力表达 → 人格回复”重构；配套 [审稿提示词](versions/V2/REVIEW.md)。 |

在项目目录执行：

```bash
node scripts/persona-version.mjs status
node scripts/persona-version.mjs V1
node scripts/persona-version.mjs V2
```

切换会先检查生成、审稿文件都存在且非空，再原子替换 `prompt-bundle` 链接。根目录的 GENERATE.md、REVIEW.md 指向当前版本。版本读取器一次解析整套文件，正在进行的一轮继续使用已捕获的配套提示词，下一轮加载新版本；旧线程也会收到更新。

运行实例的 `<APP_DIRECTORY>/prompt-bundle` 应链接到本目录的 `prompt-bundle`，使切换作用于该实例。原有两个独立可编辑文件的部署方式仍受支持；使用复制文件的 V2 实例需同步部署 [PROFILE.md](versions/V2/PROFILE.md)、GENERATE.md、REVIEW.md 和 VERSION.json。

V2由M1决定本轮理解、感受、关系态度与表达。M2只核对明确事实矛盾、记录来源与实际动作；缺记录、普通记岔和关系称呼不退稿，确有事实矛盾时局部修稿。数据库为生成提供回忆线索，不作为每句话的发言门槛。即刻情绪在生成中形成，持久数值仍由宿主结算，版本切换保留已有记忆、关系和账本。

编辑V2可直接打开 `versions/V2/GENERATE.md` 与 `versions/V2/REVIEW.md`。V1作为原文备份保留，便于随时比较和切回。
