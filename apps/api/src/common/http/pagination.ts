import type { Page } from '@forgeops/contracts';

export function toPage<T>(items: T[], total: number, page: number, pageSize: number): Page<T> {
  return { items, total, page, pageSize };
}

export function offsetOf(page: number, pageSize: number): number {
  return (page - 1) * pageSize;
}
