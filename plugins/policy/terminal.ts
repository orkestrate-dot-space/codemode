// Asks the person at a terminal. The question goes to the terminal itself and the answer is read from it, so it cannot be piped
// in or given as an option.
import { closeSync, constants, openSync, readSync, writeSync } from 'node:fs'
import { isatty } from 'node:tty'

export function isTerminal(path: string | undefined): path is string {
  if (!path?.startsWith('/dev/')) return false
  try {
    const fd = openSync(path, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK)
    try { return isatty(fd) } finally { closeSync(fd) }
  } catch { return false }
}

/** Whether the person at this terminal types yes. */
export async function yes(terminal: string, question: string, signal: AbortSignal): Promise<boolean> {
  // Without waiting in the read, so that it ends with the command: a read left behind would take what is typed next.
  const fd = openSync(terminal, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK)
  try {
    const buffer = Buffer.alloc(1024)
    const typed = (): string | undefined => {
      try { return buffer.toString('utf8', 0, readSync(fd, buffer)) } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EAGAIN') return undefined
        throw e
      }
    }
    while (typed()) { /* typed before the question was there */ }
    writeSync(fd, `${question}\nType yes to allow it: `)
    for (let answer = ''; !signal.aborted; await Bun.sleep(50)) {
      const more = typed()
      if (more === undefined) continue
      answer += more
      if (more === '' || answer.includes('\n')) return answer.trim().toLowerCase() === 'yes'
    }
    return false
  } finally { closeSync(fd) }
}
