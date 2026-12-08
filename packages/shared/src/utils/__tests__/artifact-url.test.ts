// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  ARTIFACT_DATA_FIELDS,
  collectMarkdownArtifactRefs,
  markdownArtifactFields,
  parseArtifactRef,
  rewriteMarkdownArtifactRefs,
  splitMarkdownArtifactImages,
} from '../artifact-url.js';

describe('video artifact remapping', () => {
  it('keeps cover source identity paired with src through the shared clone walk', () => {
    const data: Record<string, unknown> = {
      src: 'movie.mp4',
      coverUrl: 'cover.jpg',
      coverSourceSrc: 'movie.mp4',
    };
    const clones = new Map([
      ['movie.mp4', 'copy.mp4'],
      ['cover.jpg', 'copy.jpg'],
    ]);
    for (const field of ARTIFACT_DATA_FIELDS) {
      const ref = parseArtifactRef(data[field]);
      if (ref) data[field] = clones.get(ref.key) ?? data[field];
    }
    expect(data).toEqual({
      src: 'copy.mp4',
      coverUrl: 'copy.jpg',
      coverSourceSrc: 'copy.mp4',
    });
  });
});

describe('markdownArtifactFields', () => {
  it('walks a note body', () => {
    expect(markdownArtifactFields({ type: 'note', content: 'x' })).toEqual([
      'content',
    ]);
  });

  it('leaves prose-bearing node types alone', () => {
    expect(markdownArtifactFields({ type: 'text', content: 'x' })).toEqual([]);
    expect(markdownArtifactFields({ type: 'question', content: 'x' })).toEqual(
      [],
    );
    expect(markdownArtifactFields({})).toEqual([]);
  });
});

describe('parseArtifactRef', () => {
  it('treats a bare key as owned by the caller-supplied canvas', () => {
    expect(parseArtifactRef('art_abc.png')).toEqual({
      canvasId: null,
      key: 'art_abc.png',
    });
  });

  it('extracts the owning canvas from a canvas-scoped URL', () => {
    expect(parseArtifactRef('/api/canvas/cv_1/artifact/art_abc.png')).toEqual({
      canvasId: 'cv_1',
      key: 'art_abc.png',
    });
  });

  it('rejects references the server-side clone cannot handle', () => {
    expect(parseArtifactRef('data:image/png;base64,AAA')).toBeNull();
    expect(parseArtifactRef('blob:http://localhost/abc')).toBeNull();
    expect(parseArtifactRef('https://example.com/a.png')).toBeNull();
    expect(parseArtifactRef('./relative/a.png')).toBeNull();
    expect(parseArtifactRef('')).toBeNull();
    expect(parseArtifactRef(undefined)).toBeNull();
  });
});

describe('collectMarkdownArtifactRefs', () => {
  it('collects distinct embedded image references', () => {
    const markdown = [
      '# Title',
      '![one](art_one.png)',
      '![again](art_one.png)',
      '![titled](art_two.png "caption")',
      '![angle](<art_three.png>)',
      '![legacy](/api/canvas/cv_src/artifact/art_four.png)',
      '![external](https://example.com/a.png)',
      '![inline](data:image/png;base64,AAA)',
      '[not an image](art_five.png)',
    ].join('\n\n');

    expect(collectMarkdownArtifactRefs(markdown)).toEqual([
      'art_one.png',
      'art_two.png',
      'art_three.png',
      '/api/canvas/cv_src/artifact/art_four.png',
    ]);
  });

  it('returns nothing for empty or image-free markdown', () => {
    expect(collectMarkdownArtifactRefs('')).toEqual([]);
    expect(collectMarkdownArtifactRefs('plain text')).toEqual([]);
  });

  it('ignores image syntax inside code spans, code blocks, and escaped text while collecting real images', () => {
    const markdown = [
      'Inline code: `![](<artifactKey>)` and `` `![alt](<otherKey>)` ``.',
      'Escaped bang: \\![escaped](escaped_art.png)',
      '',
      '```markdown',
      '![fenced-backtick](fenced_one.png)',
      '```',
      '',
      '~~~md',
      '![fenced-tilde](<fenced_two.png>)',
      '~~~',
      '',
      '    ![indented](indented_art.png)',
      '',
      '> ```',
      '> ![quoted-fence](quoted_fence.png)',
      '> ```',
      '>',
      '> ![quoted-real](art_quoted.png)',
      '',
      '- List item with continuation image:',
      '  ![list-real](<art_list.png>)',
      '  and inline sample `![sample](list_code.png)`',
      '',
      'Unclosed backtick ` still lets real ![after-tick](art_tick.png) parse.',
      '',
      '| Syntax | Output |',
      '| --- | --- |',
      '| `![](table_code.png)` | ![table-real](art_table.png "cell (1)") |',
      '',
      '```markdown',
      '![unclosed-fence](unclosed_fence.png)',
    ].join('\n');

    expect(collectMarkdownArtifactRefs(markdown)).toEqual([
      'art_quoted.png',
      'art_list.png',
      'art_tick.png',
      'art_table.png',
    ]);
  });
});

describe('rewriteMarkdownArtifactRefs', () => {
  it('rewrites only the destinations the resolver maps', () => {
    const markdown =
      '![one](art_one.png)\n\n![two](<art_two.png>)\n\n![keep](art_keep.png "cap")';
    const map = new Map([
      ['art_one.png', 'art_new_one.png'],
      ['art_two.png', 'art_new_two.png'],
    ]);

    expect(rewriteMarkdownArtifactRefs(markdown, (ref) => map.get(ref))).toBe(
      '![one](art_new_one.png)\n\n![two](art_new_two.png)\n\n![keep](art_keep.png "cap")',
    );
  });

  it('preserves the trailing title and closing paren', () => {
    expect(
      rewriteMarkdownArtifactRefs('![a](old.png "title")', () => 'new.png'),
    ).toBe('![a](new.png "title")');
  });

  it('leaves markdown links untouched', () => {
    expect(rewriteMarkdownArtifactRefs('[a](old.png)', () => 'new.png')).toBe(
      '[a](old.png)',
    );
  });

  it('rewrites real inline images without mutating matching code spans or code blocks', () => {
    const markdown = [
      'Syntax guide: `![](<artifactKey>)` and `![](art_same.png)`.',
      '',
      '![diagram](art_same.png "caption (v1)")',
      '',
      '```md',
      '![](art_same.png)',
      '![angle](<art_same.png>)',
      '```',
      '',
      '[![linked](<art_same.png>)](https://example.com)',
    ].join('\n');

    const map = new Map([['art_same.png', 'art_cloned.png']]);
    expect(rewriteMarkdownArtifactRefs(markdown, (ref) => map.get(ref))).toBe(
      [
        'Syntax guide: `![](<artifactKey>)` and `![](art_same.png)`.',
        '',
        '![diagram](art_cloned.png "caption (v1)")',
        '',
        '```md',
        '![](art_same.png)',
        '![angle](<art_same.png>)',
        '```',
        '',
        '[![linked](art_cloned.png)](https://example.com)',
      ].join('\n'),
    );
  });
});

describe('splitMarkdownArtifactImages', () => {
  it('splits text and artifact images in order, whatever the image syntax', () => {
    expect(
      splitMarkdownArtifactImages(
        'See ![](a.png) and ![cap](<b.png> "title") then ![](https://example.com/c.png) end',
      ),
    ).toEqual([
      { text: 'See ' },
      { image: 'a.png' },
      { text: ' and ' },
      { image: 'b.png' },
      { text: ' then ![](https://example.com/c.png) end' },
    ]);
  });

  it('leaves image syntax in code and escaped text as text', () => {
    const markdown = 'Code `![](a.png)` and escaped !\\[](b.png) stay.';
    expect(splitMarkdownArtifactImages(markdown)).toEqual([{ text: markdown }]);
  });
});
