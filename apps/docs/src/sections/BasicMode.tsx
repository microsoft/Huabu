// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Bot, Settings as SettingsIcon } from 'lucide-react';

import {
  Callout,
  Code,
  DocImage,
  DocLink,
  H2,
  H3,
  P,
  PageLayout,
  Shortcut,
  type TocEntry,
} from '../components';
import { NODE_ICON } from '../config/nodeIcons';

const toc: TocEntry[] = [
  { id: '1-install-huabu', label: 'Install Huabu' },
  { id: '2-follow-the-setup-guide', label: 'Follow the setup guide' },
  { id: '3-create-a-space', label: 'Create a Space' },
  { id: '4-add-content-to-your-space', label: 'Add content to your Space' },
  { id: '5-think-and-work-with-ai', label: 'Think and work with AI' },
];

export default function BasicMode() {
  return (
    <PageLayout
      title="Basic Mode"
      description="Install Huabu, follow the setup guide, and start working in a Space."
      toc={toc}
    >
      <P>
        This is the usual way to use Huabu: everything runs on your own
        computer. To run Huabu on a server, or to use agents on several devices,
        see{' '}
        <DocLink href="/docs/server-and-devices">
          Server &amp; Several Devices
        </DocLink>
        .
      </P>

      <H2>1. Install Huabu</H2>
      <P>
        Download the installer from{' '}
        <DocLink href="https://github.com/microsoft/Huabu/releases/latest">
          GitHub Releases
        </DocLink>
        . Updates arrive inside the app.
      </P>
      <ul className="text-fg-muted list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed">
        <li>
          <strong>Windows:</strong> run the file that starts with{' '}
          <Code>Huabu-Setup</Code> and ends in <Code>.exe</Code>.
        </li>
        <li>
          <strong>macOS:</strong> macOS builds are zip files for now. Download
          the one for your Mac (<Code>arm64</Code> for Apple silicon,{' '}
          <Code>x64</Code> for Intel), unzip it, and drag <Code>Huabu.app</Code>{' '}
          to Applications.
        </li>
      </ul>
      <P>On first launch, accept the license. The setup guide starts next.</P>

      <H2>2. Follow the setup guide</H2>
      <P>The first time you open Huabu, a two-step setup guide starts.</P>
      <ol className="text-fg-muted list-decimal space-y-1.5 pl-5 text-[15px] leading-relaxed">
        <li>
          <strong>Home folder.</strong> Huabu saves your Spaces here. A folder
          is suggested; keep it or choose another, then select{' '}
          <strong>Continue</strong>.
        </li>
        <li>
          <strong>Connect your Agent.</strong> Huabu lists the agents it can
          already use as <strong>Ready</strong>. Select{' '}
          <strong>Start using Huabu</strong>.
        </li>
      </ol>
      <P>
        You can open the guide again from <strong>Help &gt; Setup guide</strong>{' '}
        in the macOS menu bar, or from <strong>Setup guide</strong> in the app
        menu on Windows.
      </P>
      <P>
        The agent keeps its own account, models, and permissions. Huabu does not
        need a model of its own.
      </P>
      <H3>If you do not see your agent</H3>
      <P>
        Install an agent on your computer and sign in to it, for example Claude,
        Codex, Gemini, or GitHub Copilot. Run it once in a terminal to finish
        signing in. With no agent ready, the guide shows commands you can copy
        to install one. Claude and Codex also need their ACP adapter, not only
        the command-line tool.
      </P>
      <P>
        Then select <strong>Look again</strong>, or{' '}
        <strong>Set up later</strong> to carry on without one. An agent that is
        installed but not yet added has an <strong>Add</strong> button that
        opens Settings (
        <SettingsIcon
          aria-label="Settings"
          className="inline-block size-[1em] align-[-0.15em]"
        />
        , or <Shortcut combo="mod+," />
        ), where you can add it under <strong>Devices and Agents</strong>. See{' '}
        <DocLink href="/docs/ai/external-agents">External Agents</DocLink> for
        all supported agents and setup details.
      </P>

      <H2>3. Create a Space</H2>
      <P>
        A <strong>Space</strong> is an independent place to think and work on a
        topic, question, or project. Inside your Home, select{' '}
        <strong>New Space</strong> to create a Space and open it immediately.
      </P>
      <DocImage
        src="/docs/quick-start/create-canvas.png"
        alt="Huabu Space list with the New Space button"
        caption="Create a Space for the topic or project you want to work on."
        className="mx-auto max-w-2xl"
      />

      <H2>4. Add content to your Space</H2>
      <P>There are several ways to bring content into a Space:</P>
      <ul className="text-fg-muted list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed">
        <li>
          <strong>Paste</strong> — copy text or an image anywhere and paste it
          straight into your Space.
        </li>
        <li>
          <strong>Drag and drop</strong> — drop files from your computer into
          your Space.
        </li>
        <li>
          <strong>Keep useful AI results</strong> — drag a useful block from a
          Chat reply into your Space, where it becomes its own node. See{' '}
          <DocLink href="/docs/work-in-a-space#drag-content-into-the-space">
            Drag content into the Space
          </DocLink>
          .
        </li>
        <li>
          <strong>Upload or Link</strong> — from the toolbar, choose{' '}
          <strong>Upload Files</strong> to add a PDF or image, or{' '}
          <strong>Add Links</strong> to bring in a web page.
        </li>
        <li>
          <strong>Create a node</strong> — start from scratch with a{' '}
          <NODE_ICON.note
            aria-hidden
            className="inline-block size-[1em] align-[-0.15em]"
          />{' '}
          <strong>Note</strong>,{' '}
          <NODE_ICON.text
            aria-hidden
            className="inline-block size-[1em] align-[-0.15em]"
          />{' '}
          <strong>Text</strong>,{' '}
          <NODE_ICON.frame
            aria-hidden
            className="inline-block size-[1em] align-[-0.15em]"
          />{' '}
          <strong>Frame</strong>, or{' '}
          <NODE_ICON.sketch
            aria-hidden
            className="inline-block size-[1em] align-[-0.15em]"
          />{' '}
          <strong>Sketch</strong> from the toolbar.
        </li>
      </ul>
      <DocImage
        src="/docs/quick-start/add-content.png"
        alt="Huabu toolbar with the Upload or Link menu open showing Upload Files and Add Links, alongside the Note, Text, Frame, and Sketch tools"
        caption="Add content by pasting, dragging, uploading — or create a Note, Text, Frame, or Sketch from the toolbar."
        className="mx-auto max-w-2xl"
      />

      <H2>5. Think and work with AI</H2>
      <P>
        Every conversation lives in the{' '}
        <DocLink href="/docs/work-with-ai">Chat Panel</DocLink>. Open it with
        the top-right button (
        <Bot
          aria-label="Open chat panel"
          className="inline-block size-[1em] align-[-0.15em]"
        />
        ), start a new conversation, and select your connected Agent Profile.
        You can:
      </P>
      <ul className="text-fg-muted list-disc space-y-1.5 pl-5 text-[15px] leading-relaxed">
        <li>
          <strong>Discuss your materials</strong> — select the nodes you want as
          context, ask questions, and drag useful parts of a reply back into
          your Space to keep organizing your thinking.
        </li>
        <li>
          <strong>Work on the Space</strong> — ask the agent to create, edit,
          arrange, or connect materials, then review its changes and keep or
          revert them.
        </li>
      </ul>
      <P>
        Start a new conversation to work with another Profile. Each agent brings
        the tools and capabilities of its own harness; supported model, mode,
        and permission controls appear when the agent exposes them.
      </P>
      <P>
        Prefer to ask right beside your material? Add an{' '}
        <NODE_ICON.question
          aria-hidden
          className="inline-block size-[1em] align-[-0.15em]"
        />{' '}
        <DocLink href="/docs/work-with-ai">Agent Node</DocLink> in your Space to
        start a conversation in place, so it stays in context with the ideas and
        sources around it.
      </P>
      <Callout tone="tip" title="Where to next">
        Continue with{' '}
        <DocLink href="/docs/work-in-a-space">Work in a Space</DocLink> to learn
        how to select, arrange, connect, and frame materials in a Space. For
        deeper AI workflows, continue with{' '}
        <DocLink href="/docs/work-with-ai">Work with AI</DocLink> or configure{' '}
        <DocLink href="/docs/ai/external-agents">External Agents</DocLink>.
      </Callout>
    </PageLayout>
  );
}
