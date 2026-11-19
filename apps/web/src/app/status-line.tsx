export interface Line {
  state: string
  timer?: string | undefined
}

export const count = (value: number) => value.toLocaleString('en-US')

export const secondsLeft = (until: number, now: number | undefined) => (now === undefined ? undefined : Math.max(0, Math.ceil((until - now) / 1000)))

const clock = (seconds: number) => `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`

export const timerOf = (text: string, seconds: number | undefined) => (seconds === undefined ? undefined : `${text} ${clock(seconds)}.`)

export function LineOf({ line }: { line: Line }) {
  return (
    <p>
      <span role="status">{line.state}</span>
      {line.timer && <> {line.timer}</>}
    </p>
  )
}
