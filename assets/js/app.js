// If you want to use Phoenix channels, run `mix help phx.gen.channel`
// to get started and then uncomment the line below.
// import "./user_socket.js"

// You can include dependencies in two ways.
//
// The simplest option is to put them in assets/vendor and
// import them using relative paths:
//
//     import "../vendor/some-package.js"
//
// Alternatively, you can `npm install some-package --prefix assets` and import
// them using a path starting with the package name:
//
//     import "some-package"
//
// If you have dependencies that try to import CSS, esbuild will generate a separate `app.css` file.
// To load it, simply add a second `<link>` to your `root.html.heex` file.

// Include phoenix_html to handle method=PUT/DELETE in forms and buttons.
import "phoenix_html"
// Establish Phoenix Socket and LiveView configuration.
import {Socket} from "phoenix"
import {LiveSocket} from "phoenix_live_view"
import {hooks as colocatedHooks} from "phoenix-colocated/gbrain"
import topbar from "../vendor/topbar"

const csrfToken = document.querySelector("meta[name='csrf-token']").getAttribute("content")
const liveSocket = new LiveSocket("/live", Socket, {
  longPollFallbackMs: 2500,
  params: {_csrf_token: csrfToken},
  hooks: {
    ...colocatedHooks,
    // Chat thread — lazy-loads older history on upward scroll, and
    // keeps the newest message in view when the user is already at
    // the bottom.
    //
    // Layout contract: the container is `flex flex-col-reverse`, so
    // the visual BOTTOM of the thread is `scrollTop === 0`. Newest
    // messages render at DOM-start = visual bottom; oldest live at
    // DOM-end = visual top.
    //
    // Under reverse layout, Chromium and recent Firefox give a
    // positive `scrollTop` that grows as the user scrolls UP (toward
    // older content). Older Safari (and some legacy WebKit) flip the
    // sign — `scrollTop` goes NEGATIVE. We normalize via
    // `Math.abs(scrollTop)` so both directions behave identically.
    //
    // The hook only pushes `load_older_messages` when:
    //   * the page has more history to load (set server-side via the
    //     `data-has-more` attribute), and
    //   * the user has scrolled close to the visually-top edge.
    //
    // Throttling: the server flips `loading_older?` on its end and
    // ignores duplicate pushes; we also gate locally with `inFlight`
    // so a burst of scroll events doesn't spam the WS.
    ChatThread: {
      mounted() {
        this.inFlight = false

        // Distance to the visually-top edge under flex-col-reverse:
        //   distanceFromTop = scrollHeight - clientHeight - |scrollTop|
        // Distance to the visually-bottom edge:
        //   distanceFromBottom = |scrollTop|
        this.distanceFromTop = () =>
          this.el.scrollHeight - this.el.clientHeight - Math.abs(this.el.scrollTop)
        this.distanceFromBottom = () => Math.abs(this.el.scrollTop)

        this.maybeLoadOlder = () => {
          if (this.inFlight) return
          if (this.el.dataset.hasMore !== "true") return
          if (this.distanceFromTop() > 400) return
          this.inFlight = true
          this.pushEventTo(this.el, "load_older_messages", {})
        }

        this.el.addEventListener("scroll", this.maybeLoadOlder, { passive: true })

        // Drag-and-drop visual hint. `phx-drop-target` already wires
        // file drops up to the LV's allow_upload, but it produces no
        // visual feedback on dragover — users don't know they can
        // drop. Toggle `data-drag-over` on the thread element; CSS
        // paints a dashed accent ring while files are being dragged
        // over.
        //
        // dragenter fires often (every child crossing); track a depth
        // counter so dragleave only clears when we truly leave the
        // element, not when crossing internal children.
        this.dragDepth = 0
        this.isFileDrag = (e) =>
          e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf("Files") !== -1

        this.onDragEnter = (e) => {
          if (!this.isFileDrag(e)) return
          this.dragDepth++
          this.el.setAttribute("data-drag-over", "true")
        }
        this.onDragOver = (e) => {
          if (this.isFileDrag(e)) e.preventDefault()
        }
        this.onDragLeave = (e) => {
          if (!this.isFileDrag(e)) return
          this.dragDepth = Math.max(0, this.dragDepth - 1)
          if (this.dragDepth === 0) this.el.removeAttribute("data-drag-over")
        }
        this.onDrop = () => {
          this.dragDepth = 0
          this.el.removeAttribute("data-drag-over")
        }

        this.el.addEventListener("dragenter", this.onDragEnter)
        this.el.addEventListener("dragover", this.onDragOver)
        this.el.addEventListener("dragleave", this.onDragLeave)
        this.el.addEventListener("drop", this.onDrop)
      },
      updated() {
        // The server has answered (or there's just nothing more to
        // load). Either way, drop the in-flight gate so the next
        // upward-scroll can request the next page.
        this.inFlight = false
      }
    },

    // Dev command palette (cmd+K).
    //
    // Server owns: tool catalog, filtering, dispatch (see
    // `GBrainWeb.DevCmdKLive` + `GBrainWeb.Dev.Tools`).
    // Browser owns: open/close, focus, instant keyboard nav.
    //
    // Layout note: the <dialog> shell lives in root.html.heex
    // (outside the LV) so morphdom can't strip its `open`
    // attribute — that bug closed the dialog every time the user
    // hit an arrow key. The hook attaches to the LV's panel root
    // (#cmdk-panel) but reaches up to #cmdk-dialog for show/close.
    DevCmdK: {
      mounted() {
        const dialog = document.getElementById("cmdk-dialog")
        const input  = () => document.getElementById("cmdk-input")
        const isMod  = (e) => e.metaKey || e.ctrlKey

        // Document-level listener for openers. Bound once across the
        // session; the per-mount hook code (input keydown etc.) is
        // separate so re-mounts don't double-register here.
        //
        // - cmd+K from anywhere
        // - "/" when the user isn't already typing into something
        if (!window.__cmdkKeyBound) {
          window.__cmdkKeyBound = true
          document.addEventListener("keydown", (e) => {
            const dlg = document.getElementById("cmdk-dialog")
            if (!dlg) return

            if (isMod(e) && (e.key === "k" || e.key === "K")) {
              e.preventDefault()
              if (dlg.open) dlg.close()
              else openDialog()
              return
            }

            // "/" — only when nothing else is focused (GitHub style),
            // so we don't hijack `/` inside form inputs, textareas,
            // or contenteditables.
            if (e.key === "/" && !dlg.open) {
              const t = e.target
              const tag = t && t.tagName
              const typing =
                tag === "INPUT" ||
                tag === "TEXTAREA" ||
                tag === "SELECT" ||
                (t && t.isContentEditable)
              if (!typing) {
                e.preventDefault()
                openDialog()
              }
            }
          })
        }

        const openDialog = () => {
          if (!dialog) return
          if (!dialog.open) dialog.showModal()
          // Reset scope server-side and clear the input box.
          const i = input()
          if (i) i.value = ""
          this.pushEventTo(this.el, "opened", {})
          setTimeout(() => { if (i) { i.focus(); i.select() } }, 0)
        }
        // Expose so the document-level listener can call it.
        window.__cmdkOpen = openDialog

        // Backdrop click closes (the <dialog> receives clicks that
        // land outside its inner panel).
        if (dialog && !dialog.__cmdkBackdropBound) {
          dialog.__cmdkBackdropBound = true
          dialog.addEventListener("click", (e) => {
            if (e.target === dialog) dialog.close()
          })
        }

        // Arrow / Enter / Escape / Tab go through the hook so they're
        // instant — no phx-debounce, no LV round-trip lag — and
        // discrete events match the LV's handlers exactly.
        // Listener on the panel (this.el) so it only fires when the
        // palette is the focus context.
        this.el.addEventListener("keydown", (e) => {
          if (e.target.id !== "cmdk-input") return
          switch (e.key) {
            case "ArrowDown":
              e.preventDefault()
              this.pushEventTo(this.el, "nav", { dir: "down" })
              break
            case "ArrowUp":
              e.preventDefault()
              this.pushEventTo(this.el, "nav", { dir: "up" })
              break
            case "Enter":
              e.preventDefault()
              this.pushEventTo(this.el, "select", {})
              break
            case "Escape":
              e.preventDefault()
              this.pushEventTo(this.el, "back", {})
              break
            case "Tab":
              // Autocomplete the input with the active item's label
              // (no execution — that's still Enter only). Lets the
              // user refine via more typing.
              e.preventDefault()
              this.autocompleteFromActive()
              break
          }
        })

        // LV asks us to POST a form (sign-in/sign-out — needs a
        // session-cookie write the LV can't do over WS).
        this.handleEvent("cmdk:post", ({ url, params }) => {
          const form = document.createElement("form")
          form.method = "post"
          form.action = url
          form.style.display = "none"
          for (const [k, v] of Object.entries(params || {})) {
            const inp = document.createElement("input")
            inp.type = "hidden"; inp.name = k; inp.value = v
            form.appendChild(inp)
          }
          document.body.appendChild(form)
          form.submit()
        })

        this.handleEvent("cmdk:close", () => { if (dialog && dialog.open) dialog.close() })

        // LV cleared the query (entered/exited a sub-picker). Sync
        // the input element since `phx-update="ignore"` keeps the
        // LV from touching it directly.
        this.handleEvent("cmdk:clear-input", () => {
          const i = input()
          if (i) { i.value = ""; i.focus() }
        })
      },

      // Read the active item's primary label (the first <span> inside
      // the row) and replace the input's text with it, then nudge the
      // LV to re-filter. The LV remains the source of truth for the
      // match list — we just type into it.
      autocompleteFromActive() {
        const item = this.el.querySelector('[aria-selected="true"]')
        if (!item) return
        const label = item.querySelector("span")?.textContent?.trim()
        if (!label) return
        const i = document.getElementById("cmdk-input")
        if (!i) return
        i.value = label
        // Move cursor to end so additional typing extends, doesn't
        // overwrite. Then push a filter event so the LV catches up.
        i.setSelectionRange(label.length, label.length)
        this.pushEventTo(this.el, "filter", { value: label })
      }
    },

    // Chat composer.
    //
    // - Auto-grows the textarea up to its max-height, then scrolls internally.
    // - Enter sends; Shift+Enter inserts a newline.
    // - Click on Send (or Enter) submits the form, then *immediately* clears
    //   and refocuses the textarea — synchronously, in the same user-gesture
    //   tick — so iOS keeps the keyboard open across the roundtrip instead of
    //   dismissing it and bouncing the layout.
    ChatComposer: {
      mounted() {
        const form = this.el
        const ta = form.querySelector("textarea[name='chat[content]']")
        const send = form.querySelector("button[type='submit']")
        if (!ta) return

        this.ta = ta

        const autogrow = () => {
          ta.style.height = "auto"
          ta.style.height = ta.scrollHeight + "px"
        }
        this.autogrow = autogrow
        autogrow()
        ta.addEventListener("input", autogrow)

        const submitAndReset = () => {
          if (!ta.value.trim()) return
          // Submit first so the form's current value is captured for phx-submit,
          // then clear + refocus synchronously to keep the iOS keyboard up.
          form.requestSubmit()
          ta.value = ""
          autogrow()
          ta.focus()
        }

        // IME safety — belt and suspenders.
        //
        // `e.isComposing` covers most browsers, but older Safari and
        // some Android keyboards don't set it reliably. We track
        // composition state via `compositionstart` / `compositionend`
        // ourselves; the `compositionend` flip runs through a 0ms
        // setTimeout so the Enter keydown that ends composition can
        // still see `composing === true` and bail out. The NEXT Enter
        // (after composition wraps up) submits as normal.
        this.composing = false
        ta.addEventListener("compositionstart", () => { this.composing = true })
        ta.addEventListener("compositionend", () => {
          setTimeout(() => { this.composing = false }, 0)
        })

        ta.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" || e.shiftKey) return
          if (e.isComposing || this.composing) return
          e.preventDefault()
          submitAndReset()
        })

        if (send) {
          send.addEventListener("click", (e) => {
            e.preventDefault()
            submitAndReset()
          })
        }
      },
      updated() {
        // Server may have re-rendered with a different value (e.g. after
        // a flash error left the form populated). Resync the auto-grow.
        if (this.ta && this.autogrow) this.autogrow()
      }
    },

    // Persist the connection-create reveal across LiveView reconnects.
    //
    // Phoenix LiveView re-runs `mount/3` on every websocket reconnect
    // (tab blur, laptop sleep, flaky network) — which drops the
    // freshly-minted token off the page mid-copy. The server can't
    // re-derive the token (we only store the SHA-256 hash). Solution:
    // when the server mints a token it pushes `minted-persist` with
    // the payload; this hook stores it under `gbrain:minted:<memory_id>`
    // in sessionStorage. On mount, the hook reads sessionStorage and
    // pushes the value back to the server via `restore_minted`, which
    // re-assigns `:minted` so the reveal screen survives. Token never
    // round-trips through the server again.
    //
    // sessionStorage (not localStorage) so closing the tab clears it —
    // the token is a "show once, copy now" credential, not a long-lived
    // record. Dismiss button + the server's `minted-clear` event both
    // wipe the stash deterministically.
    // Let password managers (1Password, Bitwarden, browser-built-in)
    // detect a saveable credential submit, then prevent page navigation.
    //
    // The flow: the user clicks the submit button → the browser dispatches
    // a `submit` event. Password-manager extensions register their own
    // listener on `document` (capture phase) and offer to save when they
    // see fields with autocomplete="username" + autocomplete="new-password".
    // We register our handler in the bubble phase and call preventDefault()
    // there — that runs AFTER the extension's capture handler, so the
    // save offer fires while the page stays put. Without this hook, the
    // form would either submit (page navigates, no chance to save) or be
    // swallowed by phx-submit (extension never sees the event).
    SaveCredentials: {
      mounted() {
        this.handler = (e) => {
          // bubble phase — password manager has already seen the event
          e.preventDefault()
        }
        this.el.addEventListener("submit", this.handler)
      },
      destroyed() {
        if (this.handler) this.el.removeEventListener("submit", this.handler)
      }
    },

    MintedReveal: {
      mounted() {
        const memoryId = this.el.dataset.memoryId
        if (!memoryId) return

        this.key = `gbrain:minted:${memoryId}`

        this.handleEvent("minted-persist", ({ minted }) => {
          try { sessionStorage.setItem(this.key, JSON.stringify(minted)) } catch (_) {}
        })

        this.handleEvent("minted-clear", () => {
          try { sessionStorage.removeItem(this.key) } catch (_) {}
        })

        // Try to restore on mount. If the server is already showing a
        // mint (race: the LV re-mounted milliseconds after the create
        // event), the server will overwrite our restore — fine.
        try {
          const raw = sessionStorage.getItem(this.key)
          if (raw) {
            const minted = JSON.parse(raw)
            if (minted && minted.name && minted.token) {
              this.pushEvent("restore_minted", minted)
            }
          }
        } catch (_) {}
      }
    }
  },
})

// Show progress bar on live navigation and form submits. Color is
// brand terracotta at 70% alpha so the bar reads as an accent, not
// a blocker; topbar.js accepts any browser-valid CSS color string.
topbar.config({barColors: {0: "oklch(58% 0.155 38 / 0.7)"}, shadowColor: "rgba(0, 0, 0, .3)"})
window.addEventListener("phx:page-loading-start", _info => topbar.show(300))
window.addEventListener("phx:page-loading-stop", _info => topbar.hide())

// Mobile subject-sidebar toggle (Lately/People/Records/Timeline/Chat/etc).
// Lives in app.js — not as an inline <script> in the component — so it's
// available regardless of how the page was reached: hard load OR LiveView
// push_navigate from a page that doesn't include the topbar. The inline
// version silently no-op'd on LV navs because browsers don't execute
// dynamically-inserted <script> tags from diff patches.
//
// The component still renders the button + overlay markup; this just
// owns the toggle/close/Escape wiring.
;(function () {
  if (window.__gbrainSidebarBound) return
  window.__gbrainSidebarBound = true

  let lastFocused = null

  function getEls(prefix) {
    return {
      overlay: document.getElementById(prefix + "-menu-overlay"),
      toggle: document.getElementById(prefix + "-menu-toggle"),
    }
  }

  function setOpen(prefix, open) {
    const { overlay, toggle } = getEls(prefix)
    if (!overlay || !toggle) return
    if (open) {
      lastFocused = document.activeElement
      overlay.hidden = false
      toggle.setAttribute("aria-expanded", "true")
      document.body.style.overflow = "hidden"
    } else {
      overlay.hidden = true
      toggle.setAttribute("aria-expanded", "false")
      document.body.style.overflow = ""
      if (lastFocused && typeof lastFocused.focus === "function") lastFocused.focus()
    }
  }

  window.gbrainSidebar = {
    toggle(prefix) {
      const overlay = document.getElementById(prefix + "-menu-overlay")
      if (!overlay) return
      setOpen(prefix, overlay.hidden)
    },
  }

  document.addEventListener("keydown", e => {
    if (e.key !== "Escape") return
    // Close the first open subject menu we find.
    const overlays = document.querySelectorAll('[id$="-menu-overlay"]')
    for (let i = 0; i < overlays.length; i++) {
      if (!overlays[i].hidden) {
        const prefix = overlays[i].id.replace(/-menu-overlay$/, "")
        setOpen(prefix, false)
        return
      }
    }
  })
})()

// connect if there are any LiveViews on the page
liveSocket.connect()

// expose liveSocket on window for web console debug logs and latency simulation:
// >> liveSocket.enableDebug()
// >> liveSocket.enableLatencySim(1000)  // enabled for duration of browser session
// >> liveSocket.disableLatencySim()
window.liveSocket = liveSocket

// The lines below enable quality of life phoenix_live_reload
// development features:
//
//     1. stream server logs to the browser console
//     2. click on elements to jump to their definitions in your code editor
//
if (process.env.NODE_ENV === "development") {
  window.addEventListener("phx:live_reload:attached", ({detail: reloader}) => {
    // Enable server log streaming to client.
    // Disable with reloader.disableServerLogs()
    reloader.enableServerLogs()

    // Open configured PLUG_EDITOR at file:line of the clicked element's HEEx component
    //
    //   * click with "c" key pressed to open at caller location
    //   * click with "d" key pressed to open at function component definition location
    let keyDown
    window.addEventListener("keydown", e => keyDown = e.key)
    window.addEventListener("keyup", _e => keyDown = null)
    window.addEventListener("click", e => {
      if(keyDown === "c"){
        e.preventDefault()
        e.stopImmediatePropagation()
        reloader.openEditorAtCaller(e.target)
      } else if(keyDown === "d"){
        e.preventDefault()
        e.stopImmediatePropagation()
        reloader.openEditorAtDef(e.target)
      }
    }, true)

    window.liveReloader = reloader
  })
}

