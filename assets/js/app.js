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
    // Sticky-bottom scroll for the chat thread.
    //
    // - On mount: scroll to the latest message.
    // - On update: scroll to bottom *only if* the user was already pinned
    //   to the bottom (within ~80px). If they've scrolled up to read history,
    //   leave them where they are — new messages don't yank them away.
    ChatScroll: {
      mounted() {
        this.pinned = true
        this.scrollToBottom()
        this.el.addEventListener("scroll", () => {
          const distanceFromBottom =
            this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight
          this.pinned = distanceFromBottom < 80
        }, { passive: true })
      },
      updated() {
        if (this.pinned) this.scrollToBottom()
      },
      scrollToBottom() {
        this.el.scrollTop = this.el.scrollHeight
      }
    },

    // Dev command palette (cmd+K).
    //
    // Server owns: tool catalog, filtering, dispatch (see
    // `GBrainWeb.DevCmdKLive` + `GBrainWeb.Dev.Tools`).
    // Browser owns: open/close, instant arrow nav (no debounce
    // round-trip), focus, posting forms when the LV asks.
    DevCmdK: {
      mounted() {
        const dialog = this.el
        const isMod  = (e) => e.metaKey || e.ctrlKey
        const input  = () => document.getElementById("cmdk-input")

        // cmd+K toggles. Document-level listener bound once.
        if (!window.__cmdkKeyBound) {
          window.__cmdkKeyBound = true
          document.addEventListener("keydown", (e) => {
            const dlg = document.getElementById("cmdk-dialog")
            if (!dlg) return
            if (isMod(e) && (e.key === "k" || e.key === "K")) {
              e.preventDefault()
              if (dlg.open) dlg.close()
              else { dlg.showModal(); dlg.dispatchEvent(new CustomEvent("cmdk:opened")) }
            }
          })
        }

        // Tell the LV when the user opens; reset scope server-side.
        dialog.addEventListener("cmdk:opened", () => {
          const i = input()
          if (i) i.value = ""
          this.pushEventTo(this.el, "opened", {})
          setTimeout(() => { if (i) { i.focus(); i.select() } }, 0)
        })

        // Backdrop click closes.
        dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close() })

        // Arrow / Enter / Escape go through the hook so they're
        // instant — no phx-debounce, no LV round-trip lag.
        dialog.addEventListener("keydown", (e) => {
          if (e.target.id !== "cmdk-input") return
          if (e.key === "ArrowDown") {
            e.preventDefault()
            this.pushEventTo(this.el, "nav", { dir: "down" })
          } else if (e.key === "ArrowUp") {
            e.preventDefault()
            this.pushEventTo(this.el, "nav", { dir: "up" })
          } else if (e.key === "Enter") {
            e.preventDefault()
            this.pushEventTo(this.el, "select", {})
          } else if (e.key === "Escape") {
            e.preventDefault()
            this.pushEventTo(this.el, "back", {})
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

        this.handleEvent("cmdk:close", () => { if (dialog.open) dialog.close() })

        // LV cleared the query (entered/exited a sub-picker) — sync
        // the input element since `phx-update="ignore"` keeps the LV
        // from touching it directly.
        this.handleEvent("cmdk:clear-input", () => {
          const i = input()
          if (i) { i.value = ""; i.focus() }
        })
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

        ta.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault()
            submitAndReset()
          }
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
    }
  },
})

// Show progress bar on live navigation and form submits
topbar.config({barColors: {0: "#29d"}, shadowColor: "rgba(0, 0, 0, .3)"})
window.addEventListener("phx:page-loading-start", _info => topbar.show(300))
window.addEventListener("phx:page-loading-stop", _info => topbar.hide())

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

