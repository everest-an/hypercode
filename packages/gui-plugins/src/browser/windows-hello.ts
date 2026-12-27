// On Windows 11 the system WebAuthn dialog ("Credential Dialog Xaml Host") can be created behind the browser window
// without foreground or keyboard focus. While it sits unfocused, the Windows Hello PIN field ignores the physical
// keyboard. Chromium relies on the OS to foreground the dialog, which does not happen for every caller; this watcher
// brings the dialog to the front while a passkey request is waiting on it.

const DIALOG_CLASS = "Credential Dialog Xaml Host"

const POLL_MS = 100

const RETRY_MS = 500

/** How long a request may take to make the dialog appear. Once found, the dialog is watched until it closes. */
const APPEAR_MS = 30_000

const VK_MENU = 0x12

const KEYEVENTF_KEYUP = 0x0002

const HWND_TOPMOST = -1

const HWND_NOTOPMOST = -2

const SWP_NOMOVE = 0x0002

const SWP_NOSIZE = 0x0001

const SWP_SHOWWINDOW = 0x0040

export type WindowsHelloFocuser = {
  /** Start watching for the system dialog of a WebAuthn request. */
  request(): void
  /** Stop watching and release timers. */
  dispose(): void
}

export function createWindowsHelloFocuser(): WindowsHelloFocuser {
  let timer: ReturnType<typeof setTimeout> | undefined
  let deadline = 0
  let found = false
  let lastFocus = 0
  let disposed = false
  let native: Promise<Native | undefined> | undefined

  const stop = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  const schedule = (delay: number) => {
    if (disposed) return
    timer = setTimeout(() => void tick(), delay)
  }

  const tick = async () => {
    timer = undefined

    if (disposed) return
    native ??= loadNative().catch(() => undefined)
    const api = await native

    if (!api || disposed) return
    const hwnd = api.findDialog()

    if (!hwnd) {
      if (found || Date.now() > deadline) return stop()

      return schedule(POLL_MS)
    }

    found = true
    const foreground = api.foreground()
    const now = Date.now()

    if (foreground !== hwnd && now - lastFocus >= RETRY_MS) {
      lastFocus = now
      api.focus(hwnd)
    }

    // The XAML controls arrive asynchronously; re-check whether focus was kept while the dialog stays open.
    schedule(foreground === hwnd ? 500 : POLL_MS)
  }

  return {
    request() {
      if (disposed) return
      deadline = Date.now() + APPEAR_MS

      if (timer !== undefined) return
      found = false
      lastFocus = 0
      schedule(0)
    },
    dispose() {
      disposed = true
      stop()
    },
  }
}



type Native = {
  findDialog: () => number
  foreground: () => number
  focus: (hwnd: number) => void
}

async function loadNative(): Promise<Native> {
  const ffi = await import("ffi-rs")
  const t = ffi.DataType

  // KnownDLLs loaded from System32; never a path from the environment.
  ffi.open({ library: "oc-windows-hello-user32", path: "user32.dll" })
  ffi.open({ library: "oc-windows-hello-kernel32", path: "kernel32.dll" })

  const user = "oc-windows-hello-user32"
  const kernel = "oc-windows-hello-kernel32"

  const findDialog = () =>
    ffi.load({
      library: user,
      funcName: "FindWindowW",
      retType: t.U64,
      paramsType: [t.WString, t.U64],
      paramsValue: [DIALOG_CLASS, 0],
    })

  const foreground = () =>
    ffi.load({
      library: user,
      funcName: "GetForegroundWindow",
      retType: t.U64,
      paramsType: [],
      paramsValue: [],
    })

  const focus = (hwnd: number) => {
    const current = ffi.load({
      library: kernel,
      funcName: "GetCurrentThreadId",
      retType: t.U32,
      paramsType: [],
      paramsValue: [],
    })

    const pid = Buffer.alloc(4)

    const foregroundWindow = foreground()

    const foregroundThread = foregroundWindow
      ? ffi.load({
          library: user,
          funcName: "GetWindowThreadProcessId",
          retType: t.U32,
          paramsType: [t.U64, t.U8Array],
          paramsValue: [foregroundWindow, pid],
        })
      : 0

    const targetThread = ffi.load({
      library: user,
      funcName: "GetWindowThreadProcessId",
      retType: t.U32,
      paramsType: [t.U64, t.U8Array],
      paramsValue: [hwnd, pid],
    })

    const attachedForeground = foregroundThread !== 0 && foregroundThread !== current
    const attachedTarget = targetThread !== 0 && targetThread !== current && targetThread !== foregroundThread

    const attach = (thread: number, attach: number) =>
      ffi.load({
        library: user,
        funcName: "AttachThreadInput",
        retType: t.I32,
        paramsType: [t.U32, t.U32, t.I32],
        paramsValue: [current, thread, attach],
      })

    try {
      if (attachedForeground) attach(foregroundThread, 1)

      if (attachedTarget) attach(targetThread, 1)

      const windowPos = (after: number, flags: number) =>
        ffi.load({
          library: user,
          funcName: "SetWindowPos",
          retType: t.I32,
          paramsType: [t.U64, t.I64, t.I32, t.I32, t.I32, t.I32, t.U32],
          paramsValue: [hwnd, after, 0, 0, 0, 0, flags],
        })

      const foregroundWindowTo = (target: number) => {
        ffi.load({
          library: user,
          funcName: "BringWindowToTop",
          retType: t.I32,
          paramsType: [t.U64],
          paramsValue: [target],
        })
        ffi.load({
          library: user,
          funcName: "SetForegroundWindow",
          retType: t.I32,
          paramsType: [t.U64],
          paramsValue: [target],
        })
        ffi.load({
          library: user,
          funcName: "SetFocus",
          retType: t.U64,
          paramsType: [t.U64],
          paramsValue: [target],
        })
      }

      // A synthetic Alt tap lets SetForegroundWindow take focus from a background process as well.
      ffi.load({
        library: user,
        funcName: "keybd_event",
        retType: t.Void,
        paramsType: [t.U8, t.U8, t.U32, t.U64],
        paramsValue: [VK_MENU, 0, 0, 0],
      })
      ffi.load({
        library: user,
        funcName: "keybd_event",
        retType: t.Void,
        paramsType: [t.U8, t.U8, t.U32, t.U64],
        paramsValue: [VK_MENU, 0, KEYEVENTF_KEYUP, 0],
      })
      // Raise the dialog over every window first, then let it activate normally: topmost during activation would keep
      // the XAML PIN field from taking keyboard input.
      windowPos(HWND_TOPMOST, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW)
      foregroundWindowTo(hwnd)
      windowPos(HWND_NOTOPMOST, SWP_NOMOVE | SWP_NOSIZE)
      foregroundWindowTo(hwnd)
    } finally {
      if (attachedTarget) attach(targetThread, 0)

      if (attachedForeground) attach(foregroundThread, 0)
    }
  }

  return { findDialog, foreground, focus }
}
