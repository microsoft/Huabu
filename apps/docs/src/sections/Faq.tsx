// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Code, DocLink, H2, P, PageLayout, type TocEntry } from '../components';

const toc: TocEntry[] = [
  { id: 'my-agent-is-not-listed', label: 'My agent is not listed' },
  { id: 'macos-will-not-open-huabu', label: 'macOS will not open Huabu' },
  { id: 'i-have-no-agent', label: 'I have no agent' },
  { id: 'who-pays-for-the-model', label: 'Who pays for the model?' },
  { id: 'where-is-my-work-saved', label: 'Where is my work saved?' },
];

export default function Faq() {
  return (
    <PageLayout
      title="FAQ"
      description="Short answers to common questions about installing and connecting agents."
      toc={toc}
    >
      <H2>My agent is not listed</H2>
      <P>
        Install it and sign in once in a terminal, then restart Huabu. Claude
        and Codex need their ACP adapter, not just the command-line tool.
        Details are in{' '}
        <DocLink href="/docs/ai/external-agents">External Agents</DocLink>.
      </P>

      <H2>macOS will not open Huabu</H2>
      <P>
        Move <Code>Huabu.app</Code> out of Downloads into Applications, then
        open it from there.
      </P>

      <H2>I have no agent</H2>
      <P>
        Use Built-In Pi, an optional chat model you set up in Settings. See{' '}
        <DocLink href="/docs/ai/models-and-capabilities">
          Models &amp; Capabilities
        </DocLink>
        .
      </P>

      <H2>Who pays for the model?</H2>
      <P>
        You are responsible for any charges from your agent&apos;s provider.
        Huabu has no model service and sends no usage data to Microsoft.
      </P>

      <H2>Where is my work saved?</H2>
      <P>
        As plain files in your Home folder. See{' '}
        <DocLink href="/docs/space/data-and-backup">Data &amp; Files</DocLink>.
      </P>
    </PageLayout>
  );
}
