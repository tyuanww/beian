import { useLayoutEffect, useRef, useState } from "react";
import { Button, Empty, Modal, Table, Tag } from "antd";
import { Pagination } from "../chrome/Pagination";
import { deskCardState, deskClock, deskShortId, type DeskCardRow } from "./deskBoard";
import { paginateRows } from "./paginateRows";

type Props = {
  title: string;
  hint?: string;
  rows: DeskCardRow[];
  onOpen: (id: string) => void;
};

export function DeskCol({ title, hint, rows, onOpen }: Props) {
  const [open, setOpen] = useState(false);
  const [requestedPage, setRequestedPage] = useState(1);
  const tableViewport = useRef<HTMLDivElement>(null);
  const { page, pageCount, rows: items } = paginateRows(rows, requestedPage);

  if (requestedPage !== page) setRequestedPage(page);

  useLayoutEffect(() => {
    tableViewport.current?.scrollTo(0, 0);
  }, [open, page]);

  const openAll = () => {
    setRequestedPage(1);
    setOpen(true);
  };

  const openRecord = (id: string) => {
    setOpen(false);
    onOpen(id);
  };

  return (
    <div className="review-col">
      <div className="review-col-head">
        <strong>{title}</strong>
        <div className="review-col-head-right">
          <span>{rows.length}</span>
          <Button type="text" size="small" className="review-col-all" onClick={openAll}>
            全部
          </Button>
        </div>
      </div>
      <p className="review-col-hint" aria-hidden={hint ? undefined : true}>{hint}</p>
      <div className="review-col-list">
        {rows.length === 0 ? <div className="review-col-empty" /> : null}
        {rows.map((row) => (
          <button
            key={row.id}
            type="button"
            className="review-card is-compact"
            onClick={() => onOpen(row.id)}
          >
            <div className="review-card-summary">
              <span className="review-card-name" title={row.title}>
                {row.title}
              </span>
              <strong className="review-card-summary-state" title={row.live || undefined}>
                {deskCardState(row)}
              </strong>
            </div>
            <div className="review-card-time">{deskClock(row.at)}</div>
          </button>
        ))}
      </div>
      <Modal
        title={title}
        open={open}
        onCancel={() => setOpen(false)}
        centered
        classNames={{ container: "desk-column-dialog", body: "desk-column-dialog-body" }}
        footer={<Pagination page={page} pageCount={pageCount} total={rows.length} onPageChange={setRequestedPage} />}
        width={720}
        destroyOnHidden
      >
        <div className="desk-column-dialog-scroll" ref={tableViewport}>
          {items.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这一列是空的" />
          ) : <Table<DeskCardRow>
            className="desk-column-dialog-table"
            rowKey="id"
            size="small"
            pagination={false}
            dataSource={items}
            onRow={(row) => ({ onClick: () => openRecord(row.id), style: { cursor: "pointer" } })}
            columns={[
              {
                title: "品名",
                dataIndex: "title",
                render: (name: string, row) => (
                  <button
                    type="button"
                    className="desk-column-dialog-record"
                    onClick={(event) => {
                      event.stopPropagation();
                      openRecord(row.id);
                    }}
                  >
                    {name}
                  </button>
                ),
              },
              { title: "ID", dataIndex: "id", width: 120, render: (v: string) => deskShortId(v) },
              {
                title: "状态",
                width: 120,
                render: (_, row) => <Tag color={row.statusColor}>{row.statusText}</Tag>,
              },
              { title: "使用人", dataIndex: "actor", width: 100, render: (v: string) => v || "—" },
              {
                title: "工作时间",
                dataIndex: "at",
                width: 160,
                render: (v: string) => deskClock(v),
              },
            ]}
          />}
        </div>
      </Modal>
    </div>
  );
}
