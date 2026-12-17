// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { DocLink, H2, P, PageLayout, type TocEntry } from '../components';

const toc: TocEntry[] = [
  { id: 'my-agent-is-not-listed', label: 'My agent is not listed' },
  { id: 'i-have-no-agent', label: 'I have no agent' },
  {
    id: 'another-device-asks-for-the-source',
    label: 'Another device asks for the source',
  },
];

export default function Faq() {
  return (
    <PageLayout
      title="FAQ"
      description="Answers to setup problems people have run into."
      toc={toc}
    >
      <H2>My agent is not listed</H2>
      <P>
        Install it and sign in once in a terminal, then restart Huabu. Claude
        and Codex need their ACP adapter, not just the command-line tool.
        Details are in{' '}
        <DocLink href="/docs/ai/external-agents">External Agents</DocLink>.
      </P>

      <H2>I have no agent</H2>
      <P>
        Use Built-In Pi, an optional chat model you set up in Settings. See{' '}
        <DocLink href="/docs/ai/models-and-capabilities">
          Models &amp; Capabilities
        </DocLink>
        .
      </P>

      <H2>Another device asks for the source</H2>
      <P>
        Connecting a server or another computer needs Node.js and the Huabu
        source for now. A desktop app on that computer needs neither: see{' '}
        <DocLink href="/docs/server-and-devices">
          Server &amp; Several Devices
        </DocLink>
        .
      </P>
    </PageLayout>
  );
}
