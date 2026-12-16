<p align="center"><a href="README.md">English</a> | 简体中文</p>

<h1 align="center">
	<img src="assets/huabu-logo.svg" alt="Huabu logo" width="64" align="absmiddle" />
	Huabu
</h1>

<p align="center"><strong>你和你的 agent，在这里一起思考。</strong></p>

<p align="center">
	<img src="assets/huabu-collaboration.svg" alt="一位蓝色的人和三个彩色的 agent，在共享的 Space 里一起整理相互连接的素材" width="800" />
</p>

<p align="center">
	<a href="https://github.com/microsoft/Huabu/releases/latest"><strong>下载</strong></a> ·
	<a href="https://microsoft.github.io/Huabu/docs/">用户手册</a> ·
	<a href="https://microsoft.github.io/Huabu/#overview">演示</a> ·
	<a href="https://github.com/microsoft/Huabu/issues">反馈</a>
</p>

Huabu 是一块无限画布，你和你的 AI agent 在上面并肩工作。笔记、文件、对话和成果，都放在同一个 Space 里。

**自带 agent。** 接入你已经在用的 agent。它们保留各自的模型、工具和权限。

## Huabu 实际效果

<table>
  <tr>
    <th width="33.33%"><a href="https://microsoft.github.io/Huabu/#agent-progress">进度一目了然</a></th>
    <th width="33.33%"><a href="https://microsoft.github.io/Huabu/#ink-sketch">画出你的想法</a></th>
    <th width="33.33%"><a href="https://microsoft.github.io/Huabu/#follow-up">在需要的地方直接提问</a></th>
  </tr>
  <tr>
    <td align="center"><a href="https://microsoft.github.io/Huabu/#agent-progress"><img src="apps/docs/landingpage/media/progress.jpg" width="280" alt="看 agent 在画布上更新进度" /></a></td>
    <td align="center"><a href="https://microsoft.github.io/Huabu/#ink-sketch"><img src="apps/docs/landingpage/media/sketch.jpg" width="280" alt="看一幅小镇草图变成分镜" /></a></td>
    <td align="center"><a href="https://microsoft.github.io/Huabu/#follow-up"><img src="apps/docs/landingpage/media/comment-on-everything.png" width="280" alt="可以评论笔记、图片、PDF、文件、网页和 AI 回复" /></a></td>
  </tr>
</table>

## 快速开始

**在本机上手。** 这是最常见的用法。

1. 安装一个 agent 并登录，比如 Claude、Codex、Gemini 或 GitHub Copilot。Claude 和 Codex 还需要各自的 ACP adapter，见 [External Agents](https://microsoft.github.io/Huabu/docs/ai/external-agents/)。
2. 打开 Huabu，按 Setup guide 操作。之后可以从 **Setup guide** 菜单项重新打开。
3. 新建一个 Space，打开 Chat，选择 agent。

**用服务器或多台设备。** 在一台机器（服务器或另一台电脑）上运行 Huabu，再从其他设备的浏览器或桌面应用打开同一个 Huabu，并使用各设备上的 agent。见 [Server & Several Devices](https://microsoft.github.io/Huabu/docs/server-and-devices/)。

Huabu 不提供模型服务。agent 使用它自己的账号，其服务商可能按用量收费。完整指南见 [用户手册](https://microsoft.github.io/Huabu/docs/)。

## 从源码构建

环境要求：Node.js 24.16.0+ 和 pnpm 10+。请使用 `.nvmrc` 中固定的版本。

```bash
pnpm install
pnpm start:desktop   # desktop app
pnpm start:web       # web app and server
```

热重载和质量检查见 [贡献指南](CONTRIBUTING.md#local-development)。如需把 Huabu 作为服务器供其他设备使用，见 [服务器部署指南](docs/server-deployment.md)。

## 数据、凭据与所连接的服务

Huabu 把 Space 及其素材存放在用户选定的 Home 文件夹中。打包版桌面应用保存的凭据，会使用操作系统保护的存储进行静态加密。

Huabu 不会向 Microsoft 发送遥测、崩溃报告、诊断日志或使用数据。

使用 AI 功能时，所配置的模型服务商或所连接的服务，可能会收到完成该请求所需的提示词和相关 Space 内容。外部 agent 还可能读取或修改为其配置的工作目录中的文件。连接任何服务商或 agent 之前，请先了解其条款、隐私做法、数据处理控制和权限；除非已获授权使用，请勿提供敏感材料。

## 研究状态与负责任使用

Huabu 以研究和实验用途发布。AI 生成的内容可能不准确、不完整、有偏见或不安全，Huabu 也未针对所有语言、模型或下游场景进行评估。请勿将其用于高风险或时间紧迫的决策，也不要用在未经合格人员审核就直接采用输出结果的工作流程中。

完整的预期用途说明、评估摘要、局限性和负责任使用指南，请阅读 [RAI_README.md](RAI_README.md)。

## 引用

引用 Huabu 时，请引用下面的第一篇论文（[arXiv:2610.30893](https://arxiv.org/abs/2610.30893)）。如果用到了 sketch 功能，请再引用第二篇（[arXiv:2610.39905](https://arxiv.org/abs/2610.39905)）。

```bibtex
@misc{chen2026workingrepresentationmalleableworkspaces,
      title={Working Through Representation: Malleable Workspaces for Human-Agent Knowledge Work},
      author={Nan Chen and Long Ling and Luna K. Qiu and Zilong Wang and Yuqing Yang},
      year={2026},
      eprint={2610.30893},
      archivePrefix={arXiv},
      primaryClass={cs.HC},
      url={https://arxiv.org/abs/2610.30893},
}
```

```bibtex
@misc{wang2026inkitiateinitiatingsteeringagent,
      title={Inkitiate: Initiating and Steering Agent Assistance through Ink in a Spatial Workspace},
      author={Liangwei Wang and Nan Chen and Luna K. Qiu and Zilong Wang and Fugee Tsung and Yuyu Luo and Yuqing Yang},
      year={2026},
      eprint={2610.39905},
      archivePrefix={arXiv},
      primaryClass={cs.HC},
      url={https://arxiv.org/abs/2610.39905},
}
```

## 支持与反馈

我们通过 [Huabu issue tracker](https://github.com/microsoft/Huabu/issues) 尽力提供社区支持。支持相关说明见 [SUPPORT.md](SUPPORT.md)。安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告。

## 参与贡献

欢迎提交 bug 报告、文档反馈和研究反馈。贡献指南和 Contributor License Agreement 要求见 [CONTRIBUTING.md](CONTRIBUTING.md)。本项目遵循 [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/)。

## 商标

本项目可能包含项目、产品或服务的商标或标识。使用 Microsoft 商标或标识，须遵守 [Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/legal/intellectualproperty/trademarks/usage/general)。在本项目的修改版本中使用 Microsoft 商标或标识，不得造成混淆，或暗示获得 Microsoft 赞助。使用任何第三方商标或标识，须遵守该第三方的政策。

## 许可

本仓库直接包含的材料依据 [MIT License](LICENSE) 授权，另有说明的除外。通过 GitHub Releases 分发的打包版 Huabu 应用，适用该发布版本附带的许可条款。
