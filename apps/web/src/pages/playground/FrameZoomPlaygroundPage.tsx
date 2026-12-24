// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import {
  Panel,
  ReactFlow,
  useReactFlow,
  useStore,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useRef, useState } from 'react';

import { FRAME_LAYOUT_CONFIG, getNodeSize } from '@huabu/shared/canvas-engine';

import { Button } from '@/components/Common/Button';
import { isWhiteAccent } from '@/components/Nodes/design/accentTokens';
import { CardOutline } from '@/components/Nodes/design/CardOutline';
import {
  canvasRadius,
  nodeMetricsForSize,
} from '@/components/Nodes/design/nodeDesign';
import { frameVisualMetricsForSize } from '@/components/Nodes/frame/frameDesign';
import { FrameHeader } from '@/components/Nodes/frame/FrameHeader';
import { getFrameHeaderMetrics } from '@/components/Nodes/frame/frameHeaderMetrics';
import {
  FrameRegionOverlay,
  FrameZoomHeader,
} from '@/components/Nodes/frame/FrameRegionLabel';
import { CanvasFrameSurface } from '@/components/Nodes/frame/FrameSurface';
import {
  createFrameZoomStore,
  FrameZoomContext,
  FrameZoomController,
  useFrameHitTargets,
  useFrameSuppressed,
} from '@/components/Nodes/frame/FrameZoomContext';
import { noteSurfaceStyle } from '@/components/Nodes/note/noteDesign';
import { ViewportSemanticPlaceholder } from '@/components/Nodes/SemanticPlaceholder';
import { frameDoubleClickTarget } from '@/components/Panels/Canvas/canvasInputPolicy';
import { fitNodesOnCanvas } from '@/utils/canvasViewport';

import { productHuntFixture } from './productHuntFixture';

import type { ReactFlowInstance } from '@xyflow/react';

const modules = [
  [
    '协作架构',
    'Bot 与协调者',
    '谁接收用户的请求？',
    '任务与派发',
    '同一目标可以有多次执行尝试。',
  ],
  [
    '任务流转',
    '拆分需求',
    '将目标分解成可以独立验收的任务。',
    '验收结果',
    '协调者检查交付结果，再决定是否重试。',
  ],
  [
    '通信机制',
    'Inbox · 收件箱',
    '执行报告如何唤醒等待中的协调者？',
    '上下文',
    '区分长期偏好与本次执行需要的输入。',
  ],
  [
    '运行环境',
    '工作目录',
    '并行修改怎样避免互相覆盖？',
    '失败与恢复',
    '进程退出后，如何保留任务进度？',
  ],
];

const { metrics, trackGap, nodeGap } = FRAME_LAYOUT_CONFIG;
const { contentSpacing: pad, headerInset } = metrics;
const card = { width: 430, height: 320 };
const moduleSize = {
  width: 2 * (card.width + pad) + trackGap,
  height: headerInset + card.height + pad,
};
const rootSize = {
  width: 2 * (moduleSize.width + pad) + trackGap,
  height: headerInset + 2 * moduleSize.height + nodeGap + pad,
};
const nodes: Node[] = [
  {
    id: 'research',
    type: 'frame',
    position: { x: -660 - pad, y: -headerInset },
    style: {
      width: 660 + rootSize.width + 2 * pad,
      height: headerInset + rootSize.height + pad,
    },
    data: { label: 'Agent 研究', accent: 'white' },
  },
  {
    id: 'root',
    type: 'frame',
    parentId: 'research',
    zIndex: 1,
    position: { x: 660 + pad, y: headerInset },
    style: rootSize,
    data: { label: 'Orca · 多 Agent 协作', accent: 'white' },
  },
];
for (const [i, [label, first, a, second, b]] of modules.entries()) {
  const id = `module-${i}`;
  nodes.push({
    id,
    type: 'frame',
    parentId: 'root',
    zIndex: 2,
    position: {
      x: pad + (i % 2) * (moduleSize.width + trackGap),
      y: headerInset + Math.floor(i / 2) * (moduleSize.height + nodeGap),
    },
    style: moduleSize,
    data: { label, accent: 'green' },
  });
  for (const [j, [title, description]] of [
    [first, a],
    [second, b],
  ].entries()) {
    const inbox = i === 2 && j === 0;
    nodes.push({
      id: `${id}-${j}`,
      type: inbox ? 'frame' : 'note',
      parentId: id,
      zIndex: 3,
      position: { x: pad + j * (card.width + trackGap), y: headerInset },
      style: card,
      data: { label: title, description, accent: 'green' },
    });
    if (inbox) {
      const width = (card.width - 2 * pad - trackGap) / 2;
      for (const [k, label] of ['报告入队', '唤醒协调者'].entries()) {
        nodes.push({
          id: `message-${k}`,
          parentId: `${id}-${j}`,
          type: 'note',
          zIndex: 4,
          position: { x: pad + k * (width + trackGap), y: headerInset },
          style: { width, height: card.height - headerInset - pad },
          data: { label, description: k ? a : 'Worker 完成后发送执行报告。' },
        });
      }
    }
  }
}

const topics = [
  {
    id: 'minimax',
    label: 'MiniMax Code · 任务协调',
    accent: 'blue',
    position: { x: rootSize.width + 112, y: 0 },
    notes: [
      ['分解目标', '把交付目标拆成可以单独验收的工作。'],
      ['并行执行', '哪些工作可以同时开始？'],
      ['验收与重试', '保留已通过的部分，只重新派发失败的工作。'],
    ],
  },
  {
    id: 'dsh',
    label: 'DSH · 持续协作',
    accent: 'purple',
    position: { x: rootSize.width + 112, y: 610 },
    notes: [
      ['事件路由', '不同入口的消息怎样回到同一段工作？'],
      ['会话接续', '从上次确认的进度继续。'],
      ['主动唤醒', '等待新事件，而不是持续运行。'],
    ],
  },
];
const smallCard = { width: 380, height: 230 };
for (const { id, label, accent, position, notes } of topics) {
  nodes.push({
    id,
    type: 'frame',
    position,
    data: { label, accent },
    style: {
      width: notes.length * (smallCard.width + trackGap) - trackGap + 2 * pad,
      height: headerInset + smallCard.height + pad,
    },
  });
  notes.forEach(([title, description], i) =>
    nodes.push({
      id: `${id}-${i}`,
      parentId: id,
      type: 'note',
      zIndex: 1,
      style: smallCard,
      position: { x: pad + i * (smallCard.width + trackGap), y: headerInset },
      data: { label: title, description },
    }),
  );
}

// The loose note just before DSH deliberately occupies its outside heading band.
nodes.push(
  {
    id: 'question',
    type: 'note',
    position: { x: rootSize.width + 112, y: 370 },
    style: { width: 490, height: 218 },
    data: {
      label: '跨会话追问',
      description: '换一个入口，谁还记得上次讨论的要求？',
    },
  },
  {
    id: 'comparison',
    type: 'note',
    parentId: 'research',
    zIndex: 1,
    position: { x: pad, y: headerInset + 70 },
    style: { width: 540, height: 360 },
    data: {
      label: '对比视角',
      description:
        '任务失败后谁接手？执行记录和用户的长期偏好分别保存在什么地方？',
    },
  },
  {
    id: 'idea',
    type: 'note',
    parentId: 'research',
    zIndex: 1,
    position: { x: pad + 120, y: headerInset + 510 },
    style: { width: 420, height: 310 },
    data: {
      label: '给 Huabu 的启发',
      description: '从材料继续提问，不必先找到原来的会话。',
    },
  },
);

const hunt = productHuntFixture();
const sizes = new Map<string, ReturnType<typeof getNodeSize>>();
const childrenByParent = new Map<string, Node[]>();
for (const node of [...nodes, ...hunt]) {
  if (node.type === 'frame') node.data.style = { accent: node.data.accent };
  sizes.set(node.id, getNodeSize(node));
  if (!node.parentId) continue;
  const children = childrenByParent.get(node.parentId) ?? [];
  children.push(node);
  childrenByParent.set(node.parentId, children);
}

function fixtureSize(id: string) {
  const size = sizes.get(id);
  if (!size) throw new Error(`Missing playground node: ${id}`);
  return size;
}

function Topic({ id, data }: NodeProps) {
  const hidden = useFrameSuppressed(id);
  if (hidden) return null;
  const children = childrenByParent.get(id) ?? [];
  const size = fixtureSize(id);
  const metrics = getFrameHeaderMetrics(pad, size.width, 24, headerInset);
  const accent = String(data.accent);
  return (
    <CanvasFrameSurface
      frameId={id}
      accent={accent}
      borderRadius={
        frameVisualMetricsForSize(size.width, size.height).borderRadius
      }
      className="relative h-full w-full"
    >
      <FrameZoomHeader
        id={id}
        title={String(data.label)}
        metrics={metrics}
        emptyHeight={children.length === 0 ? size.height : undefined}
      >
        {(header) => (
          <FrameHeader metrics={header} accent={accent}>
            <span className="truncate font-semibold">{String(data.label)}</span>
          </FrameHeader>
        )}
      </FrameZoomHeader>
      <FrameRegionOverlay
        id={id}
        title={String(data.label)}
        childCount={children.length}
        summary={children.map((node) => node.data.label).join('\n')}
        accent={accent}
      />
    </CanvasFrameSurface>
  );
}

function Card({ id, data }: NodeProps) {
  const accent = String(data.accent ?? 'white');
  const size = fixtureSize(id);
  const radius = useStore((state) =>
    canvasRadius(
      nodeMetricsForSize(size.width, size.height).radius,
      state.transform[2],
    ),
  );
  const hidden = useFrameSuppressed(id);
  const title = String(data.label);
  const description = String(data.description);
  if (hidden) return null;
  return (
    <div
      className="bg-surface text-fg-default relative h-full w-full p-6"
      style={{ ...noteSurfaceStyle(accent), borderRadius: radius }}
    >
      {isWhiteAccent(accent) && <CardOutline radius={radius} />}
      <ViewportSemanticPlaceholder
        active
        type="note"
        data={{ type: 'note', label: title, content: description }}
        width={size.width}
        height={size.height}
        label={{ title, description }}
      />
    </div>
  );
}

const nodeTypes = { frame: Topic, note: Card };

function showTaskFlow(flow: ReactFlowInstance, duration = 0) {
  return flow.setCenter(
    pad + moduleSize.width + trackGap + moduleSize.width / 2,
    headerInset + moduleSize.height / 2,
    { zoom: 0.83, duration },
  );
}

function Levels({ productHunt }: { productHunt: boolean }) {
  const flow = useReactFlow();
  const zoom = useStore((state) => Math.round(state.transform[2] * 100));
  return (
    <Panel
      position="top-center"
      className="bg-surface text-fg-default border-edge-default flex max-w-[95vw] flex-wrap items-center justify-center gap-1 rounded-xl border p-1 shadow-sm"
    >
      <a
        className="px-2 text-sm font-semibold hover:underline"
        href={productHunt ? '?view=orca' : '?view=product-hunt'}
      >
        {productHunt ? 'Orca' : 'Product Hunt · 178'}
      </a>
      <Button
        variant="ghost"
        size="sm"
        onClick={() =>
          void flow.fitView({ padding: 0.12, maxZoom: 0.36, duration: 250 })
        }
      >
        全景
      </Button>
      {productHunt ? (
        <>
          {[
            'ph-3',
            'ph-3-1',
            'ph-3-1-1',
            'ph-3-1-1-thread',
            'ph-3-1-1-reply',
          ].map((id, i) => (
            <Button
              key={id}
              variant="ghost"
              size="sm"
              onClick={() => void fitNodesOnCanvas(flow, [id], 0.1, 5, 300)}
            >
              {['知识管理', '空间笔记', '团队版', '评论追问', '用户反馈'][i]}
            </Button>
          ))}
        </>
      ) : (
        <>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void showTaskFlow(flow, 250)}
          >
            任务流转 83%
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              void flow.setCenter(rootSize.width + 600, 480, {
                zoom: 0.34,
                duration: 250,
              })
            }
          >
            避让
          </Button>
          {(['research', 'root', 'module-2', 'module-2-0'] as const).map(
            (id, index) => (
              <Button
                key={id}
                size="sm"
                variant="ghost"
                onClick={() => void fitNodesOnCanvas(flow, [id], 0.1, 5, 300)}
              >
                {['研究', 'Orca', '通信', 'Inbox'][index]}
              </Button>
            ),
          )}
        </>
      )}
      <span className="text-fg-muted px-2 text-xs tabular-nums">{zoom}%</span>
    </Panel>
  );
}

export default function FrameZoomPlaygroundPage() {
  const [store] = useState(createFrameZoomStore);
  const view = new URLSearchParams(window.location.search).get('view');
  const productHunt = view === 'product-hunt';
  const targets = useFrameHitTargets(productHunt ? hunt : nodes, store);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected =
    selectedId &&
    targets.find(
      (node) => node.id === selectedId && !node.domAttributes?.inert,
    );
  const flowInstance = useRef<ReactFlowInstance | null>(null);
  return (
    <div className="bg-bg-default fixed inset-0 [&_.react-flow__node-frame:focus:not(:focus-visible)]:outline-none">
      <FrameZoomContext.Provider value={store}>
        <ReactFlow
          nodes={targets}
          nodeTypes={nodeTypes}
          minZoom={0.03}
          maxZoom={5}
          nodesDraggable={false}
          elementsSelectable={false}
          onNodeClick={(_, node) => setSelectedId(node.id)}
          onPaneClick={() => setSelectedId(null)}
          nodesConnectable={false}
          zoomOnDoubleClick={false}
          zIndexMode="manual"
          onInit={(flow) => {
            flowInstance.current = flow;
            if (view === 'tasks') {
              void showTaskFlow(flow);
              return;
            }
            void flow.fitView({ padding: 0.12, maxZoom: 0.36 });
          }}
          onNodeDoubleClick={(event, node) => {
            const id =
              frameDoubleClickTarget(
                event.target,
                store.getState().regionByNode,
              ) ?? node.id;
            if (flowInstance.current)
              void fitNodesOnCanvas(flowInstance.current, [id], 0.1, 5, 300);
          }}
        >
          <FrameZoomController />
          <Levels productHunt={productHunt} />
          {selected && (
            <Panel
              position="bottom-center"
              className="bg-surface text-fg-default rounded-lg px-3 py-1 text-sm"
            >
              选中：{String(selected.data.label)}
            </Panel>
          )}
        </ReactFlow>
      </FrameZoomContext.Provider>
    </div>
  );
}
