# DesignRail

DesignRail 是一个在浏览器里使用 AI 辅助工程设计的工作台。打开一个 Git 项目，你可以和智能体讨论任务，审批需要确认的操作，查看文件改动和交付文档。

接入 [design-agent](https://github.com/Bouchee/design-agent) 的 Skills 后，可以先比较设计方向，再保存选中的方向并修订。需求确认、探索方案和正式方案分别展示。正式交接前需要依据已确认的基线重新复核。技能面板显示工作流的安装和依赖状态。交付文件可以保存在项目工作区。

![DesignRail 浏览器工作台正在对比项目文档的修改](.github/readme-assets/workbench-dark.png)

## 命令执行权限

普通会话中的 Bash 命令直接执行，不弹出逐条确认。命令可用当前用户权限读写文件。请只在受信任的工作环境中运行。Sandbox 仍限制命令，删除文件需要确认。补丁、后台命令和 MCP 保留各自的审批规则。

## 本地试用

准备 Git 和 [Bun](https://bun.sh)（版本见 [package.json](package.json)）。

```bash
git clone https://github.com/Bouchee/DesignRail.git
cd DesignRail
bun install
bun run dev
```

打开终端提示的地址。要在对话中使用智能体，请在设置里添加支持 OpenAI Responses API 的模型。

在 Git 项目中保存设计任务前，请将 `/.design-tasks/` 加入项目的 `.gitignore`，并确认该目录没有已跟踪文件。工作台根据审批卡中的操作和对象执行需求决定、方案保存、正式交接、交付及优选。聊天文字不会直接授予这些权限。

工程工作流使用由 design-agent 发行方提供的可信 MCP 包。POSIX 安装时，将同一发行包的 `skills/`、`distribution/` 和 `design-mcp/` 放在应用数据目录下，按发行包说明完成服务自检。请勿覆盖已有安装。工作台按需调用 `design-mcp/design-mcp --project <项目目录>`，无需在通用 MCP 设置中重复注册。完整安装后，在受信任项目的普通主会话中可以直接试算搅拌设备和压力容器、查询工程目录和手册。无需先确认需求或保存方案。独立试算不会自动成为正式校核证据。需求分析的录入、提交、查询、展示、确认和导出均通过此入口执行。方案探索的任务查询与恢复、方向预览、保存、拒绝、修订和影响分析也使用该服务。正式方案生成、计算、修订、评审提交、优选授权和 JSON 交付均使用同一入口。

在已信任的项目中打开技能列表，可查看工程服务、沙箱和独立评审的状态。需求整理和方案设计由发行包自带的服务运行，无需在系统 PATH 中配置 Python。独立评审使用单独的评审包。

优选只在已授权项目的根会话中运行。沙箱监督器需要系统提供可信的 Python 3。先在普通会话授权候选，再在同一聊天启用 Sandbox。使用支持 `--supervised-pgid`、`--supervised-scratch` 和 `selection_start.expected_input_digest` 的发行包。工作台在沙箱内启动服务，核对任务归属与授权回执。启动响应丢失时在原聊天发送“继续”，保留原启动身份。

[开发与启动指南](CONTRIBUTING.md) · [设计工作流说明](packages/server/src/agent/SPEC.md#requirements-understanding-tools) · [许可证](LICENSE)

DesignRail 基于 [ThinkRail](https://github.com/JetBrains/thinkrail) 开发，使用 OpenAI Agents SDK。
