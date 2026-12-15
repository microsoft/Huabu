// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { Code, DocLink, H2, P, PageLayout, type TocEntry } from '../components';

const toc: TocEntry[] = [
  { id: 'windows', label: 'Windows' },
  { id: 'macos', label: 'macOS' },
  { id: 'first-launch', label: 'First launch' },
];

export default function Install() {
  return (
    <PageLayout
      title="Install"
      description="Download Huabu for Windows or macOS and open it for the first time."
      toc={toc}
    >
      <P>
        Download the latest version from{' '}
        <DocLink href="https://github.com/microsoft/Huabu/releases/latest">
          GitHub Releases
        </DocLink>
        . Updates arrive inside the app.
      </P>

      <H2>Windows</H2>
      <P>
        Download the file that starts with <Code>Huabu-Setup</Code> and ends in{' '}
        <Code>.exe</Code>. Run it and follow the steps.
      </P>

      <H2>macOS</H2>
      <P>
        macOS builds are zip files for now. Download the one for your Mac:{' '}
        <Code>arm64</Code> for Apple silicon, <Code>x64</Code> for Intel. Unzip
        it, drag <Code>Huabu.app</Code> to Applications, and open it from there.
      </P>

      <H2>First launch</H2>
      <P>
        Accept the license, then choose a <strong>Home</strong> folder. Huabu
        saves your Spaces there. Next:{' '}
        <DocLink href="/docs/basic-use">Basic Use</DocLink>.
      </P>
    </PageLayout>
  );
}
