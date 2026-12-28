// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { describe, expect, it } from 'vitest';

import {
  NOTE_SURFACE_DESIGN_CONFIG,
  noteBoundaryForAccent,
  noteSurfaceStyle,
  NOTE_SURFACE_BACKGROUND,
} from './noteDesign';
import { getAccentTokens } from '../design/accentTokens';

describe('Note surface design', () => {
  it('uses the calibrated shallow surface without further mixing', () => {
    expect(noteSurfaceStyle(null)).toEqual({
      '--note-surface-background': 'var(--bg-note-surface)',
      backgroundColor: NOTE_SURFACE_BACKGROUND,
    });
    for (const accent of ['teal', 'var(--accent-teal)', '#008080']) {
      expect(noteSurfaceStyle(accent)).toEqual({
        '--note-surface-background': getAccentTokens(accent).softBg,
        '--note-table-header-background': getAccentTokens(accent).bg,
        backgroundColor: NOTE_SURFACE_BACKGROUND,
      });
    }
  });

  it('keeps neutral table headers on white and legacy white surfaces', () => {
    for (const accent of ['white', '#fff', '#ffffff']) {
      expect(noteSurfaceStyle(accent)).toEqual({
        '--note-surface-background': getAccentTokens(accent).softBg,
        '--note-table-header-background': undefined,
        backgroundColor: NOTE_SURFACE_BACKGROUND,
      });
    }
  });

  it('uses the raw accent for the shared content-card boundary', () => {
    expect(noteBoundaryForAccent(null)).toEqual({
      borderColor: 'var(--edge-default)',
      borderWidth: NOTE_SURFACE_DESIGN_CONFIG.borderWidth,
    });
    expect(noteBoundaryForAccent('#008080')).toEqual({
      borderColor: '#008080',
      borderWidth: NOTE_SURFACE_DESIGN_CONFIG.borderWidth,
    });
  });
});
