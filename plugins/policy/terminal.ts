// Asks the person at a terminal. The question goes to the terminal itself and the answer is read from it, so it cannot be piped
// in or given as an option.
import { closeSync, constants, openSync, readSync, realpathSync, writeSync } from 'node:fs'
import { isatty } from 'node:tty'

/** Only real terminal devices, after symlinks and `..` are resolved: no `/dev/fd/*`, `/dev/stdin` or files. */
const DEVICE = /^\/dev\/(?:pts\/\d+|tty[A-Za-z0-9]*)$/

/**
 * Opens the terminal once and checks that what was opened is one. The same descriptor is then used to ask, so the path cannot
 * be swapped between the check and the question. The caller closes it.
 */
export function openTerminal(path: string | undefined): number | undefined {
  if (typeof path !== 'string' || !path.startsWith('/dev/')) return undefined
  let real: string
  try { real = realpathSync(path) } catch { return undefined }
  if (!DEVICE.test(real)) return undefined
  let fd: number
  try { fd = openSync(real, constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK | constants.O_NOFOLLOW) } catch { return undefined }
  if (isatty(fd)) return fd
  closeSync(fd)
  return undefined
}

export function isTerminal(path: string | undefined): path is string {
  const fd = openTerminal(path)
  if (fd === undefined) return false
  closeSync(fd)
  return true
}

/** Whether the person at this terminal, opened with `openTerminal`, types yes. The caller closes `fd`. */
export async function yes(fd: number, question: string, signal: AbortSignal): Promise<boolean> {
  // Without waiting in the read, so that it ends with the command: a read left behind would take what is typed next.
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
}
