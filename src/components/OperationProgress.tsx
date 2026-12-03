import { useId, type ReactNode } from 'react'

export type ProgressUpdate = {
  message: string
  completed?: number
  total?: number
}

type OperationProgressProps = {
  progress: ProgressUpdate
  children?: ReactNode
}

export function OperationProgress({
  progress,
  children,
}: OperationProgressProps) {
  const labelId = useId()
  const { message, completed, total } = progress
  const determinate =
    typeof completed === 'number' &&
    Number.isFinite(completed) &&
    typeof total === 'number' &&
    Number.isFinite(total) &&
    total > 0 &&
    completed >= 0 &&
    completed <= total

  return (
    <div className="operation-progress">
      <div className="operation-progress__heading">
        <span id={labelId} role="status" aria-live="polite" aria-atomic="true">
          {message}
        </span>
        {determinate && (
          <span className="operation-progress__count" aria-hidden="true">
            {completed.toLocaleString()} / {total.toLocaleString()}
          </span>
        )}
      </div>
      <progress
        className="operation-progress__bar"
        aria-labelledby={labelId}
        aria-valuetext={
          determinate
            ? `${completed.toLocaleString()} of ${total.toLocaleString()}`
            : undefined
        }
        {...(determinate ? { value: completed, max: total } : {})}
      />
      {children && (
        <div className="operation-progress__actions">{children}</div>
      )}
    </div>
  )
}
