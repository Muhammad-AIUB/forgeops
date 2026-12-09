import { describe, expect, it } from 'vitest';
import { escapeLike, toProjectDto } from './projects.service';

describe('projects mapping', () => {
  it('always reports integrationStatus not_configured, even with repository metadata', () => {
    const now = new Date('2026-11-30T00:00:00.000Z');
    const dto = toProjectDto({
      id: 'p',
      workspaceId: 'ws',
      name: 'P',
      slug: 'p',
      description: '',
      repository: { provider: 'github', url: 'https://github.com/a/b', defaultBranch: 'main' },
      archived: false,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      createdBy: 'u',
    });
    expect(dto.integrationStatus).toBe('not_configured');
    expect(dto.createdAt).toBe('2026-11-30T00:00:00.000Z');
    expect(dto).not.toHaveProperty('archivedAt');
  });

  it('maps a missing repository to null', () => {
    const now = new Date();
    const dto = toProjectDto({
      id: 'p', workspaceId: 'ws', name: 'P', slug: 'p', description: '', repository: null, archived: true, archivedAt: now, createdAt: now, updatedAt: now, createdBy: 'u',
    });
    expect(dto.repository).toBeNull();
    expect(dto.archived).toBe(true);
  });

  it('escapes LIKE wildcards', () => {
    expect(escapeLike('a%b_c')).toBe('a\\%b\\_c');
  });
});
