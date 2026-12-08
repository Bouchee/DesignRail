# DesignRail

DesignRail 是一个在浏览器里使用 AI 辅助工程设计的工作台。打开一个 Git 项目，你可以和智能体讨论任务，审批需要确认的操作，查看文件改动和交付文档。

接入 [design-agent](https://github.com/Bouchee/design-agent) 的 Skills 后，可以从任务书整理并确认设计需求，生成和修订概念方案，也可以对提交的方案做独立复核。交付文件可以保存在项目工作区。

![DesignRail 浏览器工作台正在对比项目文档的修改](.github/readme-assets/workbench-dark.png)

## 本地试用

准备 Git 和 [Bun](https://bun.sh)（版本见 [package.json](package.json)）。

```bash
git clone https://github.com/Bouchee/DesignRail.git
cd DesignRail
bun install
bun run dev
```

打开终端提示的地址。要在对话中使用智能体，请在设置里添加支持 OpenAI Responses API 的模型。

[开发与启动指南](CONTRIBUTING.md) · [设计工作流说明](packages/server/src/agent/SPEC.md#requirements-understanding-tools) · [许可证](LICENSE)

DesignRail 基于 [ThinkRail](https://github.com/JetBrains/thinkrail) 开发，使用 OpenAI Agents SDK。
