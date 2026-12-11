// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  IMAGE_CLOSE,
  IMAGE_OPEN,
  quotationDisplayText,
  quotationText,
} from '../quotationText';

const image = (reference: string) => `${IMAGE_OPEN}${reference}${IMAGE_CLOSE}`;

describe('quotationText', () => {
  it('writes images as their references and escapes typed image syntax', () => {
    expect(
      quotationText(`See ${image('![](artifact-1.png)')} and ![alt](a.png).`),
    ).toBe('See ![](artifact-1.png) and !\\[alt](a.png).');
  });
});

describe('quotationDisplayText', () => {
  it('reads a quotation back as the text its document shows', () => {
    const raw = `See ${image('![](artifact-1.png)')} and ![alt](a.png).`;
    expect(quotationDisplayText(quotationText(raw))).toBe(
      'See  and ![alt](a.png).',
    );
  });

  it('leaves out an image whatever it points at', () => {
    expect(
      quotationDisplayText(
        'A ![chart](https://example.com/a_(1).png "Title") B',
      ),
    ).toBe('A  B');
  });
});
