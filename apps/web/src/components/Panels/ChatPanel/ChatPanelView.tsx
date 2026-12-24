// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { ListIndentIncrease, PanelRightOpen } from 'lucide-react';

import { SidebarPanel } from '../SidebarPanel';

import type { ComponentProps } from 'react';

type Props = Omit<
  ComponentProps<typeof SidebarPanel>,
  'iconCollapsed' | 'iconExpanded' | 'compactHeader'
> & {
  remote?: boolean;
};

export function ChatPanelView({ remote, children, ...panel }: Props) {
  return (
    <SidebarPanel
      {...panel}
      iconCollapsed={<PanelRightOpen size={16} />}
      iconExpanded={<ListIndentIncrease size={16} />}
      compactHeader
    >
      <div
        className={`flex h-full min-w-0 flex-col gap-2 overflow-visible ${remote ? 'pt-0' : panel.hideHeader ? 'pt-3' : 'pt-1'}`}
      >
        {children}
      </div>
    </SidebarPanel>
  );
}
