// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { FRAME_LAYOUT_CONFIG } from '@huabu/shared/canvas-engine';

import type { Node } from '@xyflow/react';

const tracks = [
  {
    category: 'AI 助手',
    topics: ['会议记录', '销售跟进', '个人记忆', '语音输入'],
    threads: 3,
    question: '谁会为节省的时间付费？',
  },
  {
    category: '开发工具',
    topics: ['代码评审', '本地调试'],
    threads: 1,
    question: '如何接入已有仓库？',
  },
  {
    category: '设计创作',
    topics: ['界面原型', '视频剪辑'],
    threads: 0,
    question: '能否导出可继续编辑的源文件？',
  },
  {
    category: '知识管理',
    topics: ['资料收集', '空间笔记', '跨文档检索', '阅读批注', '知识库迁移'],
    threads: 5,
    question: '答案如何回到原始证据？',
  },
  {
    category: '增长与营销',
    topics: ['线索发现', '落地页', '邮件实验'],
    threads: 2,
    question: '怎样区分发布日流量和长期转化？',
  },
  {
    category: '团队协作',
    topics: ['异步沟通', '客户反馈'],
    threads: 1,
    question: '团队从什么规模开始需要共享空间？',
  },
];

interface Tile {
  id: string;
  label: string;
  width: number;
  height: number;
  description?: string;
  children?: Tile[];
  x?: number;
  y?: number;
}

const { metrics, trackGap, nodeGap } = FRAME_LAYOUT_CONFIG;
const { headerInset, contentSpacing: pad } = metrics;

function group(
  id: string,
  label: string,
  children: Tile[],
  columns: number,
  offsets: number[] = [],
): Tile {
  // Each stack grows independently, like notes added to an existing board.
  const stacks = Array.from({ length: columns }, (_, i) => ({
    tiles: [] as Tile[],
    bottom: headerInset + (offsets[i] ?? 0),
    width: 0,
  }));
  for (const child of children) {
    const stack = stacks.reduce((a, b) => (a.bottom <= b.bottom ? a : b));
    child.y = stack.bottom;
    stack.bottom += child.height + (id === 'workspace' ? 180 : nodeGap);
    stack.tiles.push(child);
    stack.width = Math.max(stack.width, child.width);
  }
  let x = pad;
  for (const stack of stacks) {
    for (const [i, child] of stack.tiles.entries()) {
      child.x = x + (i % 2 ? (stack.width - child.width) * 0.75 : 0);
    }
    x += stack.width + (id === 'workspace' ? 144 : trackGap);
  }
  const width =
    Math.max(...children.map((child) => (child.x ?? 0) + child.width)) + pad;
  const height =
    Math.max(...children.map((child) => (child.y ?? 0) + child.height)) + pad;
  return { id, label, children, width, height };
}

export function productHuntFixture(): Node[] {
  const loose: Tile[] = [];
  const categories = tracks.map(
    ({ category, topics: names, question, threads }, i) => {
      const topics = names.map((topic, j) => {
        const key = `ph-${i}-${j}`;
        const variant = (i + 2 * j) % 4;
        const products = ['轻量版', '团队版'].map((edition, k) => {
          const id = `${key}-${k}`;
          const cards: Tile[] = [
            {
              id: `${id}-pitch`,
              label: `${topic} · ${edition}的首次体验`,
              width: [340, 540, 280, 420][(variant + k) % 4],
              height: [112, 260, 390, 180][(i + j + k) % 4],
              description: k
                ? `邀请同事一起试用${topic}，记录权限设置和交接中的阻碍。`
                : `从空白开始体验${topic}，记录获得第一个可用结果前需要完成的步骤。`,
            },
            {
              id: `${id}-price`,
              label: '定价与使用限制',
              width: j === 1 ? 190 : 310,
              height: k ? 240 : 156,
              description: k
                ? '按席位付费时，临时协作者是否也计费？'
                : '免费额度用尽后，已有内容还能导出吗？',
            },
          ];
          if (j < threads && k === 1) {
            cards.push(
              group(
                `${id}-thread`,
                '评论追问',
                [
                  {
                    id: `${id}-reply`,
                    label: '用户反馈',
                    description: question,
                    width: 264,
                    height: 156,
                  },
                ],
                1,
              ),
            );
          }
          return group(
            id,
            `${topic} · ${edition}`,
            cards,
            variant === k ? 1 : 2,
            [0, 24 + j * 12],
          );
        });
        const compare = {
          id: `${key}-compare`,
          label: `${topic}的差异在哪里？`,
          description: question,
          width: variant === 0 ? 620 : 360,
          height: variant === 0 ? 230 : 126,
        };
        if (variant === 0) loose.push(compare);
        const materials =
          variant === 0
            ? products
            : variant === 2
              ? [compare, ...products]
              : [...products, compare];
        return group(key, topic, materials, variant === 3 ? 2 : 1, [0, 96]);
      });
      if (i % 2 === 0)
        loose.push({
          id: `ph-${i}-memo`,
          label: `${category} · 本周观察`,
          description: question,
          width: 380,
          height: 180,
        });
      return group(`ph-${i}`, category, topics, i === 2 ? 1 : 2, [
        0,
        [180, 75, 0, 320, 64, 120][i],
      ]);
    },
  );
  const nodes: Node[] = [];
  function visit(tile: Tile, parentId?: string, depth = 0) {
    const { id, label, width, height, children, description } = tile;
    nodes.push({
      id,
      parentId,
      type: children ? 'frame' : 'note',
      zIndex: depth,
      position: { x: tile.x ?? 0, y: tile.y ?? 0 },
      style: { width, height },
      data: {
        label,
        description,
        accent: ['white', 'green', 'teal', 'white', 'green'][depth],
      },
    });
    children?.forEach((child) => visit(child, id, depth + 1));
  }
  const [ai, dev, design, knowledge, growth, team] = categories;
  const report = group(
    'ph',
    '本期深挖 · AI 与知识管理',
    [knowledge, ai],
    2,
    [0, 340],
  );
  const material = [design, report, growth, dev, team];
  loose.forEach((note, i) => material.splice(i * 2 + 1, 0, note));
  group('workspace', '', material, 3, [0, 420, 160]);
  for (const tile of material) visit(tile);
  return nodes;
}
