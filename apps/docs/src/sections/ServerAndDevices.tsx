// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  Callout,
  Code,
  CodeBlock,
  DocLink,
  H2,
  P,
  PageLayout,
  type TocEntry,
} from '../components';

const toc: TocEntry[] = [
  { id: 'how-it-works', label: 'How it works' },
  { id: '1-run-the-huabu-server', label: 'Run the Huabu server' },
  { id: '2-open-it-from-your-devices', label: 'Open it from your devices' },
  { id: '3-connect-agents-on-each-device', label: 'Connect each device' },
];

export default function ServerAndDevices() {
  return (
    <PageLayout
      title="Server & Several Devices"
      description="Run Huabu on a server or another machine, and use the agents on all your own devices in the same Spaces."
      toc={toc}
    >
      <H2>How it works</H2>
      <P>
        One machine or server hosts Huabu and keeps your Spaces. Your other
        devices open it, and each device brings its own agents. Use this to run
        Huabu on a server or to work across computers; otherwise see{' '}
        <DocLink href="/docs/">Basic Mode</DocLink>.
      </P>

      <H2>1. Run the Huabu server</H2>
      <P>
        The server is not in the installer yet. Run it from the{' '}
        <DocLink href="https://github.com/microsoft/Huabu">source</DocLink>{' '}
        (Node.js 24.16+ and pnpm 10+):
      </P>
      <CodeBlock language="bash">
        {'pnpm install\npnpm run setup\npnpm start:web'}
      </CodeBlock>
      <P>
        Open the address it prints. For a machine that stays on, see the{' '}
        <DocLink href="https://github.com/microsoft/Huabu/blob/main/docs/server-deployment.md">
          server deployment guide
        </DocLink>
        .
      </P>
      <Callout tone="warning">
        Use HTTPS outside a network you trust, and keep sign-in on.
      </Callout>

      <H2>2. Open it from your devices</H2>
      <P>
        Use a browser, or start the desktop app with the server address (quit
        Huabu completely first; the address is read only at startup):
      </P>
      <CodeBlock language="bash">
        {'& "<install folder>\\Huabu.exe" --server https://huabu.example.com'}
      </CodeBlock>
      <P>
        That is PowerShell on Windows; use the folder where you installed Huabu.
        On macOS: <Code>open -a Huabu --args --server &lt;address&gt;</Code>.
      </P>

      <H2>3. Connect agents on each device</H2>
      <P>
        Open <strong>Settings &gt; Devices and Agents</strong>.
      </P>
      <ul className="text-fg-muted list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed">
        <li>
          <strong>Desktop app:</strong> select <strong>Connect</strong> on the
          row for this computer, marked “This device”. Its agents appear.
        </li>
        <li>
          <strong>Server or another computer:</strong> select{' '}
          <strong>Connect device</strong> and run the command it shows on that
          device. It needs Node.js and the Huabu source too.
        </li>
      </ul>
      <P>
        Each agent is listed with the device it runs on. Choose it in Chat as
        usual. See{' '}
        <DocLink href="/docs/ai/external-agents">External Agents</DocLink> for
        agent setup on a device.
      </P>
    </PageLayout>
  );
}
