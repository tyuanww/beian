import { LeftOutlined, RightOutlined } from "@ant-design/icons";

type Props = {
  page: number;
  pageCount: number;
  total: number;
  onPageChange: (page: number) => void;
};

// shadcn Pagination 的导航结构。弹窗翻页用按钮，保留当前地址。
export function Pagination({ page, pageCount, total, onPageChange }: Props) {
  const atFirst = page === 1;
  const atLast = page === pageCount;
  return (
    <nav aria-label="分页" data-slot="pagination" className="desk-column-pagination">
      <ul data-slot="pagination-content">
        <li data-slot="pagination-item">
          <button
            type="button"
            data-slot="pagination-link"
            aria-disabled={atFirst}
            onClick={() => {
              if (!atFirst) onPageChange(page - 1);
            }}
          >
            <LeftOutlined aria-hidden="true" />
            上一页
          </button>
        </li>
        <li data-slot="pagination-item">
          <span role="status" aria-current="page">第 {page} / {pageCount} 页 · 共 {total} 条</span>
        </li>
        <li data-slot="pagination-item">
          <button
            type="button"
            data-slot="pagination-link"
            aria-disabled={atLast}
            onClick={() => {
              if (!atLast) onPageChange(page + 1);
            }}
          >
            下一页
            <RightOutlined aria-hidden="true" />
          </button>
        </li>
      </ul>
    </nav>
  );
}
