# Gemini Native

面向 DeepSeek Harness（DSH）的 Gemini `/v1beta` 原生 API 插件。

它复用内置的 `pi-ai` 适配层，不替换模型路由，也不额外发起模型请求，把 DSH 通用适配层未覆盖的 Gemini 原生能力和避坑选项整合到 **设置 → 模型** 的对应供应商卡片里按需开关。

## 功能

- **原生历史回放**：`pi-ai` 为了兼容多模型会改写历史消息，丢掉 Gemini 的思维签名、服务端工具记录等原生结构，容易断掉多轮思考连续性，混用原生搜索时后续轮次也可能报错。插件在保留 `pi-ai` 流式、附件和凭据能力的前提下，按消息原样留存并回放这些 `parts`、对齐 `functionResponse.id`；还可选开启实验性的 **Gemini 4 家族跨模型互通**，在同一供应商下切换 Hydrogen / Neon / Carbon / Argon / Helium 时接着用上文思考与工具轨迹。
- **Google 原生搜索**：免去额外配置外部搜索源，直接把对应 Gemini 路由的内置 `web_search` 替换为原生 `googleSearch`（保留其余本地工具），搜索时在输入框下方实时提示，轮尾展示可展开的搜索词与来源卡片。
- **响应型号诊断**：查看 Gemini 流式响应里的 `modelVersion`。同一响应中报告的型号发生变化，或回执与请求明显不是同一型号时，状态栏会提示核对。
- **系统提示词汉化（可选）**：将匹配的 DSH 内置英文段落替换为简体中文，保留自定义文本。此选项源自 [#13144](https://github.com/deepseek-ai/deepseek-harness/discussions/13144) 的历史反馈，尚未验证它在 DSH 0.3 上能否减少型号异常，默认关闭。
- **状态栏与实时诊断**：上述能力大多在底层静默生效，输入框下方会展示当前路由生效项，点开可查看同模型与跨模型回放命中、搜索统计、汉化段数及异常告警（跨模型回放遇到 HTTP 400 时也可直接就地关闭）。

## 安装与配置

插件 0.5.0 需要 Node.js `^24.22.3 || >=26.13.1` 与 DSH `>=0.3.0-rc.2 <0.4.0-0`。仍使用 DSH 0.2.2（从 rc.2 起）的用户请固定到 [插件 v0.4.1](https://github.com/DreamAlone666/dsh-gemini-native/tree/v0.4.1)，不要跟随主分支升级。

**从 0.4.x 升级**：XHigh 改用 DSH 原生推理档位。旧会话的插件覆盖不会自动转换；如需继续使用，请在模型菜单重新选择 XHigh。自定义 Gemini API 中转若未显示该档位，请先确认上游支持，再到「设置 → 模型」为对应模型添加 `xhigh`。插件不再读写旧的覆盖记录，也不会修改已有的原生选择。

1. 打开 DSH Web 侧栏进入 **插件 → 添加插件**，直接填入仓库地址安装并启用 **Gemini Native**：

```text
https://github.com/DreamAlone666/dsh-gemini-native.git
```

   如需本地源码安装，可先克隆并安装依赖，再在「添加插件」中填入目录绝对路径：

```sh
git clone https://github.com/DreamAlone666/dsh-gemini-native.git
cd dsh-gemini-native
pnpm install
```

2. 进入 **设置 → 模型** 展开任意 Gemini API 供应商卡片（支持内置 `google` 和 `google-generative-ai` 中转，不支持 OpenAI 兼容或 Vertex 路由），勾选需要的能力即可生效。

| 能力 | 默认 | 配置位置 |
| --- | --- | --- |
| 原生历史回放 | 开 | 对应 Gemini 供应商卡片 |
| Gemini 4 家族跨模型互通（实验性） | 关 | 对应 Gemini 供应商卡片 → 原生历史回放下方 |
| 输入框下方状态提示 | 开 | 插件详情页 |
| Google 原生搜索 | 关 | 对应 Gemini 供应商卡片 |
| 系统提示词汉化 | 关 | 对应 Gemini 供应商卡片 |

## 边界与注意事项

- **会话日志与分享**：原生回放会把选中候选的原生字段写入会话日志；关闭不会删除旧记录，导出或分享会话前请留意。原生数据与 `pi-ai` 原生签名分开保存，停用插件后原签名仍正常可用。
- **卸载前的官方日志上传**：插件启用时会为含原生数据的会话自动跳过 DSH 官方 `dsh_session_log` 上传，但保护不跨卸载；卸载前若计划用官方模型继续旧会话，请先在 **设置 → 通用** 关闭「在使用官方模型 API 时上传 Session Log」。
- **回放边界**：默认只对同一供应商、同一模型的历史按消息回放。改了系统提示词、裁剪旧对话，或者在同供应商下换用兼容中转地址，都不会把已有记录一棍子打死；实在对不上的单条消息会自动退回兼容格式发送。注意：同一个供应商配置并不保证中转背后走的是同一套上游，换不兼容上游时请单独新建供应商。
- **Gemini 4 家族跨模型互通（实验性）**：默认关闭，需同时开启「原生历史回放」（关掉原生回放会暂停互通，但保留勾选）。开启后，在同一供应商的主对话中切换 `gemini-4-carbon`、`gemini-4-argon`、`gemini-4-neon`、`gemini-4-hydrogen`、`gemini-helium` 时，会尝试[原样带回先前模型的历史与思维签名](https://aistudio.google.com/docs/choosing-a-model.md?generate-content=true#pair-models)（不含特化变体，也不改变后台压缩）。聚合中转可能把不同模型分到不兼容的上游；如果带跨模型历史发出去遇到 HTTP 400，输入框下方状态栏会亮黄点，点开浮层即可一键为该供应商关闭互通，再手动重试（插件不会静默重试，关闭后不影响同模型回放，从下一条请求起对该供应商所有会话生效）。
- **回放与搜索约束**：混用 Google 原生搜索和本地工具时建议保持原生回放开启，否则续轮可能报错。关闭搜索或显式禁用工具上下文回传时，跳过含服务端工具记录的步骤，不影响普通步骤。存在不兼容 `toolConfig` 时不强行注入搜索。单帧 1 MiB、单次录制 2 MiB，超限仅跳过录制；未开启原生回放时，搜索卡片仅在当前 Host 进程内临时保留。
- **后台压缩与缓存**：只对同供应商、同模型的压缩请求做只读对齐，不录制、不生成搜索卡片、不更新主对话的型号诊断，实验性跨模型互通也不会影响压缩。原生回放不等于命中[隐式缓存](https://aistudio.google.com/docs/caching.md?generate-content=true#implicit-caching)，换模型后更不保证复用缓存，实际命中一律以 Gemini 返回的 `usageMetadata.cachedContentTokenCount` 为准。
- **型号诊断边界**：开启状态提示，且供应商启用原生回放或 Google 原生搜索时，点击输入框下方状态栏查看当前请求的回执。检查包含末帧在内的 SSE 分块，不额外调用模型，不自动重试或中断工具。回执只反映上游报告的元数据，不能证明实际使用的权重或计费型号。缺失字段、无法识别的别名或版本差异不作为错配证据。诊断不向会话回放数据添加 `responseId` 或 `modelVersion`。
- **汉化边界**：只替换段落名及原文匹配的内置指令，保留动态参数。上游更新原文后未匹配的段落继续使用原文。

## 开发与测试

```sh
pnpm install --frozen-lockfile
env -u DSH_INSTALL_DIR pnpm test
```

离线集成测试会加载真实的 Cordis、Settings、Agent Loop 与 `pi-ai`（网络使用 mock，当前验证基准为 DSH `0.3.0-rc.2`）：

```sh
# 显式指定独立运行时，避免继承启动当前 DSH 会话的旧版本。
runtime=$(mktemp -d)
npm install --prefix "$runtime" --ignore-scripts --no-audit --no-fund @deepseek-ai/dsh@0.3.0-rc.2
DSH_INSTALL_DIR="$runtime/node_modules/@deepseek-ai/dsh" pnpm test:integration
```

## License

[MIT](LICENSE)。内置英文提示词原文取自 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，其上游 MIT 版权声明保留于 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
