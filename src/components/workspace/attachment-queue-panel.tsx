import { useState, useSyncExternalStore } from "react"
import { AlertCircle, Check, ChevronRight, CircleSlash, Copy, LoaderCircle, RotateCcw, TextCursorInput, X } from "lucide-react"

import { writeClipboardText } from "@/services/clipboard/clipboard-text"
import type { AttachmentQueue, AttachmentQueueBatch, AttachmentQueueItem } from "@/services/vault/attachment-queue"

/**
 * 订阅附件队列。队列实例在 App 里常驻，这里只把它的快照接进 React。
 *
 * getServerSnapshot 返回空数组：这些组件在服务端渲染下没有意义的队列状态，
 * 返回稳定引用也不会让每次渲染都换一个新对象。
 */
export function useAttachmentQueue(queue: AttachmentQueue) {
  return useSyncExternalStore(
    (listener) => queue.subscribe(listener),
    () => queue.getSnapshot(),
    () => EMPTY_BATCHES,
  )
}

const EMPTY_BATCHES: AttachmentQueueBatch[] = []

/** 成功插入的图片已在正文可见。只有写入中或需要处理时，才在编辑区底部提供队列入口。 */
export function AttachmentFeedback({ batches, error, onClearError, onOpen }: {
  batches: AttachmentQueueBatch[]
  error: string | null
  onClearError: () => void
  onOpen: (trigger: HTMLButtonElement, batchId: string) => void
}) {
  // 重试链共享剩余失败项，旧记录的 status 可能仍是 failed，以当前可恢复项为准。
  const failed = batches.find((batch) => !batch.retrying && batch.retryableCount)
  const missing = batches.find((batch) => batch.pendingReferenceCount)
  const target = failed ?? missing ?? batches.find((batch) => batch.status === "writing" || batch.status === "queued")
  const issue = error || (failed ? "附件写入失败" : missing ? "附件引用未插入" : null)
  if (!error && !target) return null

  return (
    <div className="attachment-feedback">
      <div className="attachment-feedback-card" data-busy={!issue}>
        {issue ? <AlertCircle /> : <LoaderCircle className="animate-spin" />}
        <span role={issue ? "alert" : "status"}>{issue || (target?.status === "queued" ? "等待写入附件" : "正在写入附件")}</span>
        {!error && target ? (
          <button aria-label="查看附件记录" onClick={(event) => onOpen(event.currentTarget, target.id)} type="button">查看<ChevronRight /></button>
        ) : (
          <button aria-label="关闭粘贴提示" onPointerDown={(event) => event.preventDefault()} onClick={onClearError} type="button"><X /></button>
        )}
      </div>
    </div>
  )
}

/**
 * 附件写入队列面板。
 *
 * 进度一律按「第几个文件 / 共几个 + 每个文件的状态」呈现：底层写盘没有字节进度回调，
 * 编一个百分比只会让慢的时候更像卡死了。等待中的可以取消，失败的可以只重试失败项。
 */
export function AttachmentQueuePanel({ batches, onCancel, onDismiss, onReinsert, onRetry, preferredBatchId, references }: {
  batches: AttachmentQueueBatch[]
  onCancel: (batchId: string) => void
  onDismiss: (batchId: string) => void
  /** 取本批已写入附件的引用文本，供「复制引用」使用。 */
  references: (batchId: string) => string
  onReinsert: (batchId: string) => void
  onRetry: (batchId: string) => void
  preferredBatchId?: string
}) {
  if (batches.length === 0) return null
  // 重试只更新同一张卡片。进行时用当前任务的进度和取消入口，结束后用原批次的完整结果。
  const groups = new Map<string, AttachmentQueueBatch[]>()
  for (const batch of batches) {
    const id = batch.retryOf ?? batch.id
    const group = groups.get(id)
    if (group) group.push(batch)
    else groups.set(id, [batch])
  }
  // 从提示进入时固定对应批次，避免重试时按钮跳位。
  const ordered = Array.from(groups.values()).reverse()
  const preferred = ordered.findIndex((group) => group.some((batch) => batch.id === preferredBatchId))
  if (preferred > 0) ordered.unshift(...ordered.splice(preferred, 1))
  return (
    <section aria-label="附件写入队列" className="attachment-queue">
      {ordered.map((group) => (
        <BatchRow
          group={group}
          key={group[0].retryOf ?? group[0].id}
          onCancel={onCancel}
          onDismiss={onDismiss}
          onReinsert={onReinsert}
          onRetry={onRetry}
          references={references}
        />
      ))}
    </section>
  )
}

function BatchRow({ group, onCancel, onDismiss, onReinsert, onRetry, references }: {
  group: AttachmentQueueBatch[]
  onCancel: (batchId: string) => void
  onDismiss: (batchId: string) => void
  onReinsert: (batchId: string) => void
  onRetry: (batchId: string) => void
  references: (batchId: string) => string
}) {
  const latest = group[group.length - 1]
  const active = latest.status === "queued" || latest.status === "writing"
  const batch = active || group[0].retryOf ? latest : group[0]
  const attempts = group.filter((entry) => entry.retryOf && entry !== batch)
  const dismiss = () => group.forEach((entry) => onDismiss(entry.id))
  const done = batch.items.filter((item) => item.status === "done").length
  const failed = batch.items.filter((item) => item.status === "failed").length
  const retryable = batch.retryableCount ?? failed
  const cancelled = batch.items.filter((item) => item.status === "cancelled").length
  const waiting = batch.items.filter((item) => item.status === "waiting").length
  // 真实进度：只有「已写完 / 总数」，没有字节数就不说字节数。
  const progress = `${done + failed + cancelled} / ${batch.items.length}`
  // 文件写入与正文插入是两件事。文件写进去了、引用却没进正文时，说「已插入 N 个」是假消息。
  const inserted = batch.insertion === "inserted" || batch.insertion === "appended"
  const recoverable = (batch.referenceCount ?? 0) > 0
  // 补插只在「引用确实没进正文」时出现。已经插进去的批次再给一个按钮，只会让用户插出第二份。
  const canReinsert = batch.pendingReferenceCount > 0

  return (
    <div className="attachment-queue-batch" data-status={batch.status} role="status">
      <div className="attachment-queue-head">
        <BatchIcon batch={batch} />
        <span className="attachment-queue-title">
          {batch.status === "queued" ? "等待写入" : null}
          {batch.status === "writing" ? (batch.retryOf ? "正在重试" : "正在写入") : null}
          {batch.status === "writing" && batch.items.length > 1 ? `（${progress}）` : null}
          {batch.status === "done" ? (inserted ? `已插入 ${done} 个附件` : batch.insertedCount > 0 ? `已插入 ${batch.insertedCount} 个附件，另 ${done - batch.insertedCount} 个引用未插入` : `已写入 ${done} 个附件，正文引用未插入`) : null}
          {batch.status === "failed" ? (done > 0 ? `部分成功：成功 ${done} 个，失败 ${failed} 个` : `写入失败（${failed} 个）`) : null}
          {batch.status === "cancelled" ? (done > 0
            ? (inserted ? `已取消，仍有 ${done} 个已写入并插入正文` : `已取消，仍有 ${done} 个已写入但未插入正文`)
            : "已取消") : null}
        </span>
        <span className="attachment-queue-target">{batch.target.noteTitle || "未命名笔记"}</span>
        {!active && !retryable && !canReinsert ? (
          <button
            aria-label="从队列中移除这条记录"
            className="attachment-queue-action"
            disabled={batch.retrying}
            onClick={dismiss}
            type="button"
          >
            <X />
          </button>
        ) : null}
      </div>
      <ul className="attachment-queue-items">
        {batch.items.map((item) => (
          <li data-status={item.status} key={item.id}>
            <ItemIcon status={item.status} />
            <span className="attachment-queue-name" title={item.name}>{item.name}</span>
            <span className="attachment-queue-state">{itemStatusLabel(item)}</span>
          </li>
        ))}
      </ul>
      {!active && batch.notice ? <p className="attachment-queue-notice">{batch.notice}</p> : null}
      {attempts.length > 0 ? (
        <details className="attachment-queue-notice">
          <summary>重试记录（{attempts.length}）</summary>
          {attempts.map((attempt) => (
            <ul key={attempt.id}>
              {attempt.items.map((item) => <li key={item.id}>{item.name} · {itemStatusLabel(item)}</li>)}
            </ul>
          ))}
        </details>
      ) : null}
      {/* 已开始写入的文件无法中断，只为尚未开始的项提供取消操作。 */}
      {active && waiting > 0 ? (
        <button className="attachment-queue-retry" onClick={() => onCancel(batch.id)} type="button">
          {batch.status === "queued" ? "取消这批附件" : `取消剩余 ${waiting} 个`}
        </button>
      ) : null}
      {!active ? (
        <div className="attachment-queue-recovery">
          {retryable > 0 ? (
            <button className="attachment-queue-retry" disabled={batch.retrying} onClick={() => onRetry(batch.id)} type="button">
              <RotateCcw />
              {batch.retrying ? `正在重试 ${retryable} 个` : `只重试失败的 ${retryable} 个`}
            </button>
          ) : null}
          {canReinsert ? (
            // 附件已经在磁盘/远端了，用户要的是把引用补进正文，而不是重新上传一遍。
            <button
              className="attachment-queue-retry"
              disabled={batch.retrying || batch.reinserting}
              onClick={() => onReinsert(batch.id)}
              type="button"
            >
              <TextCursorInput />
              {batch.reinserting ? "正在插入引用" : "重新插入引用"}
            </button>
          ) : null}
          {recoverable ? <CopyReference batchId={batch.id} references={references} /> : null}
          {retryable > 0 || canReinsert ? (
            <button className="attachment-queue-dismiss" disabled={batch.retrying || batch.reinserting} onClick={dismiss} type="button">
              移除记录
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 「复制引用」。文案用「引用」不是「链接」：复制出来的是可直接粘进任意笔记的 Markdown 引用，
 * 不是 URL。失败时不假装成功——面板这块地方小，用 title 提示比再占一行更合适。
 */
function CopyReference({ batchId, references }: { batchId: string; references: (batchId: string) => string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle")
  return (
    <button
      className="attachment-queue-retry"
      data-state={state}
      onClick={() => {
        void writeClipboardText(references(batchId), "text").then((ok) => setState(ok ? "done" : "failed"))
      }}
      title={state === "failed" ? "复制失败，请手动选中正文中的引用" : "复制已写入附件的 Markdown 引用"}
      type="button"
    >
      <Copy />
      {state === "done" ? "已复制引用" : state === "failed" ? "复制失败" : "复制引用"}
    </button>
  )
}

function BatchIcon({ batch }: { batch: AttachmentQueueBatch }) {
  if (batch.status === "failed" || batch.pendingReferenceCount) return <AlertCircle className="attachment-queue-icon" data-state="failed" />
  if (batch.status === "done") return <Check className="attachment-queue-icon" data-state="done" />
  if (batch.status === "cancelled") return <CircleSlash className="attachment-queue-icon" data-state="cancelled" />
  return <LoaderCircle className="attachment-queue-icon animate-spin" data-state="busy" />
}

function ItemIcon({ status }: { status: AttachmentQueueItem["status"] }) {
  if (status === "done") return <Check className="attachment-queue-item-icon" data-state="done" />
  if (status === "failed") return <AlertCircle className="attachment-queue-item-icon" data-state="failed" />
  if (status === "cancelled") return <CircleSlash className="attachment-queue-item-icon" data-state="cancelled" />
  if (status === "writing") return <LoaderCircle className="attachment-queue-item-icon animate-spin" data-state="busy" />
  return <span aria-hidden="true" className="attachment-queue-item-dot" />
}

function itemStatusLabel(item: AttachmentQueueItem) {
  if (item.status === "waiting") return "等待中"
  if (item.status === "writing") return "写入中"
  // 重试补上的项也标出「重试」：否则这条记录会从「失败」直接变成「已写入」，看不出发生过什么。
  if (item.status === "done") return item.retried ? "已写入（重试补上）" : "已写入"
  if (item.status === "cancelled") return "已取消"
  return item.error ?? "写入失败"
}
