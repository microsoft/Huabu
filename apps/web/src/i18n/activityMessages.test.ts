// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { createInstance } from 'i18next';
import { describe, expect, it } from 'vitest';

import enCommon from './resources/en/common.json';
import ruCommon from './resources/ru/common.json';
import zhCNCommon from './resources/zh-CN/common.json';

describe('activity message counts', () => {
  it.each([
    ['activitySteps', '{{count}} step', '{{count}} steps', '{{count}} 个步骤'],
    [
      'activityToolCalls',
      '{{count}} tool call',
      '{{count}} tool calls',
      '{{count}} 次工具调用',
    ],
    [
      'activityCompletedSteps',
      'Completed {{count}} step',
      'Completed {{count}} steps',
      '已完成 {{count}} 个步骤',
    ],
    [
      'activityInterruptedSteps',
      'Interrupted · {{count}} step',
      'Interrupted · {{count}} steps',
      '已中断 · {{count}} 个步骤',
    ],
    [
      'activityErrorSteps',
      'Error · {{count}} step',
      'Error · {{count}} steps',
      '发生错误 · {{count}} 个步骤',
    ],
    [
      'activityFilesChanged',
      'Changed {{count}} file',
      'Changed {{count}} files',
      '已更改 {{count}} 个文件',
    ],
    [
      'planCompletedItems',
      '{{count}} completed item',
      '{{count}} completed items',
      '已完成 {{count}} 项',
    ],
  ] as const)(
    'localizes %s without falling back to another language',
    async (key, one, other, chinese) => {
      const translations = createInstance();
      await translations.init({
        resources: {
          en: { common: enCommon },
          'zh-CN': { common: zhCNCommon },
        },
        defaultNS: 'common',
        fallbackLng: false,
      });
      for (const count of [0, 1, 2]) {
        expect(translations.t(`messages.${key}`, { lng: 'en', count })).toBe(
          (count === 1 ? one : other).replace('{{count}}', String(count)),
        );
        expect(translations.t(`messages.${key}`, { lng: 'zh-CN', count })).toBe(
          chinese.replace('{{count}}', String(count)),
        );
      }
    },
  );
});

describe('Russian activity message counts', () => {
  const counts = [0, 1, 2, 5, 21] as const;

  it.each([
    ['activitySteps', ['0 шагов', '1 шаг', '2 шага', '5 шагов', '21 шаг']],
    [
      'activityToolCalls',
      [
        '0 вызовов инструментов',
        '1 вызов инструмента',
        '2 вызова инструментов',
        '5 вызовов инструментов',
        '21 вызов инструмента',
      ],
    ],
    [
      'activityCompletedSteps',
      [
        'Выполнено 0 шагов',
        'Выполнен 1 шаг',
        'Выполнено 2 шага',
        'Выполнено 5 шагов',
        'Выполнен 21 шаг',
      ],
    ],
    [
      'activityFilesChanged',
      [
        'Изменено 0 файлов',
        'Изменён 1 файл',
        'Изменено 2 файла',
        'Изменено 5 файлов',
        'Изменён 21 файл',
      ],
    ],
    [
      'planCompletedItems',
      [
        '0 выполненных пунктов',
        '1 выполненный пункт',
        '2 выполненных пункта',
        '5 выполненных пунктов',
        '21 выполненный пункт',
      ],
    ],
  ] as const)(
    'uses every Russian plural form for %s',
    async (key, expected) => {
      const translations = createInstance();
      await translations.init({
        resources: { ru: { common: ruCommon } },
        defaultNS: 'common',
        fallbackLng: false,
      });
      expect(
        counts.map((count) =>
          translations.t(`messages.${key}`, { lng: 'ru', count }),
        ),
      ).toEqual(expected);
    },
  );
});
