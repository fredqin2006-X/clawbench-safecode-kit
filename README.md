# ClawBench Safe Code 便携包

在 Windows 上把 **Claude Safe Code** 接入 ClawBench。便携版自带支持翻译的 ClawBench，首次启动自动创建智能体。

## 下载和使用

1. 在 [GitHub Releases](https://github.com/fredqin2006-X/clawbench-safecode-kit/releases/latest) 下载 Windows x64 ZIP，解压到可写目录。
2. 安装 [Node.js 24 LTS](https://nodejs.org/en/download) 和 [Safe Code](https://github.com/Muchuaner/safe-code/releases)。打开 Safe Code，用你自己的 Safe Code API Key 启用「API Key 接入」并按提示完成设备配对。使用时保持 Safe Code 运行。
3. 双击 `Start.cmd`。首次启动会从 npm 下载固定版本的 ACP 依赖。浏览器打开本机 ClawBench 后，选择项目和 **Claude Safe Code** 智能体即可开始使用。

默认只监听 `127.0.0.1:20661`。如端口已占用，可运行 `Start.cmd -Port 20662`。ClawBench 数据和 ACP 会话分别保存于解压目录下的 `data/` 和 `acp/claude-data/`。

## 开启翻译

先在 ClawBench 设置的 **提供商** 中添加你自己的 OpenAI 兼容或 Anthropic 兼容接口，填写模型 ID 与该服务的 API Key。翻译接口与 Safe Code 对话网关各自配置。

| 功能 | 设置位置 | 行为 |
| --- | --- | --- |
| 中文请求翻译 | 设置 → 智能体 → Claude Safe Code → 偏好 → 请求翻译 | 将含中文的普通输入翻成英文后交给智能体，聊天记录保留原文 |
| 回复翻译 | 设置 → 对话 → 翻译 | 可选结果、过程和提问，译为简体中文 |
| 实时提问卡片翻译 | 回复翻译范围勾选「提问」 | 完整卡片出现后开始翻译，保留原有可选项和提交方式 |
| 实时卡片上文翻译 | 回复翻译范围勾选「结果」或「过程」 | 完整卡片出现后立即提交已收到的对应正文，译完即显示 |

翻译默认关闭。启用后，所选正文或卡片文本会发送给你配置的翻译服务，可能产生费用。

## 接入已有的 ClawBench

已安装 ClawBench 时，请把 `acp/` 放到不含空格的路径，在该目录运行 `npm ci --omit=dev`，然后在 **设置 → 智能体 → 新建自定义 ACP** 中添加 `Claude Safe Code`。将命令中的路径替换成实际位置。

```text
node C:/Tools/ClawBench-SafeCode-Kit/acp/launch.mjs
```

此方式提供对话、停止生成和运行中追加指令。原生追加指令需要在 Safe Code 网关启用 CloudCLI 网页认证，并使用支持 ACP 追加指令的网关。本项目提供 [Safe Code 网关 revision 61 补丁](patches/safecode-gateway-revision-61-acp-steering.patch)。网关未确认插入时，ClawBench 保留消息在队列中。翻译由 ClawBench 前后端提供，已有安装需要包含本项目的翻译补丁。

Safe Code 网关 revision 68 使用对应的[插话补丁](patches/safecode-gateway-revision-68-acp-steering.patch)。前台 Bash 等工具运行时，CloudCLI 在工具调用边界接收插话。前台回合已经结束但后台任务仍在运行时，网关接收一条待续接的插话，等后台任务及其输出结束后在同一 CloudCLI 会话处理。网关按版本更新后需要重新检查补丁是否仍在。可用 `python -B tests/test_gateway_steering.py /path/to/desktop_gateway.py` 运行模拟回归。

## 凭据与源码

ACP 每次启动从本机 Claude 策略读取 Safe Code 回环中继地址和凭据。项目里没有 API Key、机器配置、会话记录或数据库。发布包不预装 Claude SDK，首次运行通过 npm 安装。

本项目使用 ClawBench v0.152.0 的固定源码和 [可审阅补丁](patches/clawbench-v0.152.0.patch)。Windows x64 源码构建需要 Git、Node.js 24 LTS 和 Go 1.25 或更新版本。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\Build.ps1
```

ClawBench 原始版权与许可见 [LICENSE](LICENSE)。Safe Code 和 Claude Agent ACP 是独立的上游项目。
