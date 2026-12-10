const DEFAULT_PAGE_SIZE = 10;

export function paginateRows<T>(
  rows: readonly T[],
  requestedPage: number,
  pageSize = DEFAULT_PAGE_SIZE,
): { page: number; pageCount: number; rows: T[] } {
  const safeSize = Number.isFinite(pageSize) ? Math.max(1, Math.trunc(pageSize)) : DEFAULT_PAGE_SIZE;
  const pageCount = Math.max(1, Math.ceil(rows.length / safeSize));
  const normalizedPage = Number.isFinite(requestedPage) ? Math.trunc(requestedPage) : 1;
  const page = Math.min(pageCount, Math.max(1, normalizedPage));
  const start = (page - 1) * safeSize;
  return { page, pageCount, rows: rows.slice(start, start + safeSize) };
}
