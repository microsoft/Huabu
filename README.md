<h1 align="center">
	<img src="assets/huabu-logo.svg" alt="Huabu logo" width="64" align="absmiddle" />
	Huabu
</h1>

<p align="center"><strong>Where you and your agents think together.</strong></p>

<p align="center">
	<img src="assets/huabu-collaboration.svg" alt="A blue human and three colorful agents organizing connected materials together in a shared Space" width="800" />
</p>

<p align="center">
	<a href="https://github.com/microsoft/Huabu/releases/latest"><strong>Download</strong></a> ·
	<a href="https://microsoft.github.io/Huabu/docs/">User Handbook</a> ·
	<a href="https://microsoft.github.io/Huabu/#overview">Demo</a> ·
	<a href="https://github.com/microsoft/Huabu/issues">Feedback</a>
</p>

Huabu is an infinite canvas where you and your AI agents work side by side. Keep notes, files, conversations, and results together in one Space.

**Bring your own agents.** Connect the agents you already use. They keep their own models, tools, and permissions.

**Install:** download the installer from [GitHub Releases](https://github.com/microsoft/Huabu/releases/latest) and run it. Details are in the [handbook](https://microsoft.github.io/Huabu/docs/).

## Huabu in Action

<table>
  <tr>
    <th width="33.33%"><a href="https://microsoft.github.io/Huabu/#agent-progress">See Progress at a Glance</a></th>
    <th width="33.33%"><a href="https://microsoft.github.io/Huabu/#ink-sketch">Sketch What You Mean</a></th>
    <th width="33.33%"><a href="https://microsoft.github.io/Huabu/#follow-up">Ask Right Where It Matters</a></th>
  </tr>
  <tr>
    <td align="center"><a href="https://microsoft.github.io/Huabu/#agent-progress"><img src="apps/docs/landingpage/media/progress.jpg" width="280" alt="Watch agents update progress on the canvas" /></a></td>
    <td align="center"><a href="https://microsoft.github.io/Huabu/#ink-sketch"><img src="apps/docs/landingpage/media/sketch.jpg" width="280" alt="Watch a town sketch become a storyboard" /></a></td>
    <td align="center"><a href="https://microsoft.github.io/Huabu/#follow-up"><img src="apps/docs/landingpage/media/comment-on-everything.png" width="280" alt="Comment on notes, images, PDFs, files, web pages and AI replies" /></a></td>
  </tr>
</table>

## Get started

**On this computer.** This is the usual way.

1. Install an agent and sign in to it, such as Claude, Codex, Gemini, or GitHub Copilot. Claude and Codex also need their ACP adapter; see [External Agents](https://microsoft.github.io/Huabu/docs/ai/external-agents/).
2. Open Huabu. A two-step setup guide asks for a Home folder, then shows the agents Huabu found. Reopen it from **Help > Setup guide** (macOS) or **Setup guide** in the app menu (Windows).
3. Create a Space, open Chat, and pick the agent.

**On a server or several devices.** Run Huabu on a server or another machine and connect the agents on your other devices. See [Server & Several Devices](https://microsoft.github.io/Huabu/docs/server-and-devices/).

Huabu does not provide a model service. Your agent keeps its own account, and its provider may charge for use. See the [User Handbook](https://microsoft.github.io/Huabu/docs/) for the full guide.

## Build from source

Requirements: Node.js 24.16.0+ and pnpm 10+. Use the version pinned in `.nvmrc`.

```bash
pnpm install
pnpm start:desktop   # desktop app
pnpm start:web       # web app and server
```

For hot reload and quality checks, see [Contributing](CONTRIBUTING.md#local-development). To run Huabu as a server for other devices, see the [server deployment guide](docs/server-deployment.md).

## Data, Credentials, and Connected Services

Huabu stores Spaces and their materials in the Home folder selected by the user. Credentials saved in the packaged desktop application are encrypted at rest using operating-system-protected storage.

Huabu does not send telemetry, crash reports, diagnostic logs, or usage data to Microsoft.

When an AI feature is used, the configured model provider or connected service may receive the prompt and relevant Space content needed to fulfill the request. External agents may also read or modify files within the working directory configured for them. Review the terms, privacy practices, data-handling controls, and permissions of every provider or agent before connecting it, and do not provide sensitive material unless its use is authorized.

## Research Status and Responsible Use

Huabu is released for research and experimental use. AI-generated output may be inaccurate, incomplete, biased, or unsafe, and Huabu has not been evaluated for every language, model, or downstream scenario. Do not use it for high-risk or time-critical decisions, or in workflows where output is acted upon without qualified human review.

For the complete intended-use statement, evaluation summary, limitations, and responsible-use guidance, read [RAI_README.md](RAI_README.md).

## Support and Feedback

Community support is available on a best-effort basis through the [Huabu issue tracker](https://github.com/microsoft/Huabu/issues). See [SUPPORT.md](SUPPORT.md) for support guidance. Report security vulnerabilities privately by following [SECURITY.md](SECURITY.md).

## Contributing

We welcome bug reports, documentation feedback, and research feedback. See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidance and Contributor License Agreement requirements. This project follows the [Microsoft Open Source Code of Conduct](https://opensource.microsoft.com/codeofconduct/).

## Trademarks

This project may contain trademarks or logos for projects, products, or services. Authorized use of Microsoft trademarks or logos is subject to and must follow [Microsoft's Trademark & Brand Guidelines](https://www.microsoft.com/legal/intellectualproperty/trademarks/usage/general). Use of Microsoft trademarks or logos in modified versions of this project must not cause confusion or imply Microsoft sponsorship. Any use of third-party trademarks or logos is subject to those third parties' policies.

## License

The materials included directly in this repository are licensed under the [MIT License](LICENSE), except where otherwise noted. The packaged Huabu application distributed through GitHub Releases is provided under the license terms included with that release.
