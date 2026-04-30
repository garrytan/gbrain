defmodule GBrainWeb.Layouts do
  @moduledoc """
  This module holds layouts and related functionality
  used by your application.
  """
  use GBrainWeb, :html

  # Compile-time gate for the floating "DEV" pill in root.html.heex.
  # Mirrors the router's `:dev_routes` gate — both flip together,
  # so the pill only ships in builds where `/dev` actually exists.
  # Runtime check (Application.compile_env) can't be called inside
  # a HEEx-compiled function; baking the value into a module attr
  # keeps the template a pure function of compile-time config.
  @dev_routes? Application.compile_env(:gbrain, :dev_routes, false)
  def dev_routes?, do: @dev_routes?

  @doc """
  Tab-title prefix used by `root.html.heex`. `"[DEV] "` in dev,
  empty in every other build. Concatenated onto the LiveView's
  `page_title` assign so set-titles still get the prefix
  (`live_title`'s `prefix:` attribute is dropped when `page_title`
  is nil, which is why we don't use it).
  """
  def title_prefix, do: if(@dev_routes?, do: "[DEV] ", else: "")

  # Embed all files in layouts/* within this module.
  # The default root.html.heex file contains the HTML
  # skeleton of your application, namely HTML headers
  # and other static content.
  embed_templates "layouts/*"

  @doc """
  Renders your app layout.

  This function is typically invoked from every template,
  and it often contains your application menu, sidebar,
  or similar.

  ## Examples

      <Layouts.app flash={@flash}>
        <h1>Content</h1>
      </Layouts.app>

  """
  attr :flash, :map, required: true, doc: "the map of flash messages"

  attr :current_scope, :map,
    default: nil,
    doc: "the current [scope](https://hexdocs.pm/phoenix/scopes.html)"

  slot :inner_block, required: true

  def app(assigns) do
    ~H"""
    <header class="navbar px-4 sm:px-6 lg:px-8">
      <div class="flex-1">
        <a href="/" class="flex-1 flex w-fit items-center gap-2">
          <img src={~p"/images/logo.svg"} width="36" />
          <span class="text-sm font-semibold">v{Application.spec(:phoenix, :vsn)}</span>
        </a>
      </div>
      <div class="flex-none">
        <ul class="flex flex-column px-1 space-x-4 items-center">
          <li>
            <a href="https://phoenixframework.org/" class="btn btn-ghost">Website</a>
          </li>
          <li>
            <a href="https://github.com/phoenixframework/phoenix" class="btn btn-ghost">GitHub</a>
          </li>
          <li>
            <.theme_toggle />
          </li>
          <li>
            <a href="https://hexdocs.pm/phoenix/overview.html" class="btn btn-primary">
              Get Started <span aria-hidden="true">&rarr;</span>
            </a>
          </li>
        </ul>
      </div>
    </header>

    <main class="px-4 py-20 sm:px-6 lg:px-8">
      <div class="mx-auto max-w-2xl space-y-4">
        {render_slot(@inner_block)}
      </div>
    </main>

    <.flash_group flash={@flash} />
    """
  end

  @doc """
  Shows the flash group with standard titles and content.

  ## Examples

      <.flash_group flash={@flash} />
  """
  attr :flash, :map, required: true, doc: "the map of flash messages"
  attr :id, :string, default: "flash-group", doc: "the optional id of flash container"

  def flash_group(assigns) do
    ~H"""
    <div id={@id} aria-live="polite">
      <.flash kind={:info} flash={@flash} />
      <.flash kind={:error} flash={@flash} />

      <.flash
        id="client-error"
        kind={:error}
        title="We can't find the internet"
        phx-disconnected={show(".phx-client-error #client-error") |> JS.remove_attribute("hidden")}
        phx-connected={hide("#client-error") |> JS.set_attribute({"hidden", ""})}
        hidden
      >
        Attempting to reconnect
        <.icon name="hero-arrow-path" class="ml-1 size-3 motion-safe:animate-spin" />
      </.flash>

      <.flash
        id="server-error"
        kind={:error}
        title="Something went wrong!"
        phx-disconnected={show(".phx-server-error #server-error") |> JS.remove_attribute("hidden")}
        phx-connected={hide("#server-error") |> JS.set_attribute({"hidden", ""})}
        hidden
      >
        Attempting to reconnect
        <.icon name="hero-arrow-path" class="ml-1 size-3 motion-safe:animate-spin" />
      </.flash>
    </div>
    """
  end

  @doc """
  Out-of-band dev launcher. `cmd+k` (or `ctrl+k`) opens an overlay
  with a fuzzy-filterable list of dev actions; arrow keys navigate,
  Enter runs, Esc / click-outside closes.

  Hidden by default — zero pixels in the rendered UI until summoned.
  Mounted in `root.html.heex` and gated by `dev_routes?/0` so it
  never ships in staging/prod builds.

  Add a launcher by extending the `ACTIONS` array in the inline
  script. Each entry is `{ label, href, hint }`.
  """
  def dev_command_palette(assigns) do
    GBrainWeb.DevOnly.ensure!()

    ~H"""
    <dialog
      id="cmdk-dialog"
      aria-label="Dev command palette"
      class="fixed inset-0 m-auto bg-transparent backdrop:bg-black/40 backdrop:backdrop-blur-sm w-[min(560px,calc(100vw-2rem))] max-h-[70vh] p-0 outline-none"
    >
      <div class="rounded-xl border border-base-content/15 bg-base-100 shadow-2xl overflow-hidden flex flex-col">
        <div class="px-4 py-3 border-b border-base-content/10 flex items-center gap-3">
          <span aria-hidden="true" class="text-base-content/40 text-sm">⌘K</span>
          <input
            id="cmdk-input"
            type="text"
            placeholder="Run a dev action…"
            autocomplete="off"
            spellcheck="false"
            aria-controls="cmdk-list"
            aria-autocomplete="list"
            class="flex-1 bg-transparent border-0 outline-none text-base placeholder:text-base-content/40"
          />
          <kbd class="text-[10px] font-mono px-1.5 py-0.5 rounded border border-base-content/15 text-base-content/50">
            esc
          </kbd>
        </div>
        <ul
          id="cmdk-list"
          role="listbox"
          aria-label="Dev actions"
          class="overflow-y-auto py-1.5"
        >
        </ul>
        <p
          id="cmdk-empty"
          hidden
          class="px-4 py-6 text-center text-sm text-base-content/50"
        >
          No matches.
        </p>
      </div>
    </dialog>

    <script>
      (function () {
        if (window.__cmdkInit) return;
        window.__cmdkInit = true;

        var ACTIONS = [
          { label: "Open dev console",    href: "/dev",           hint: "/dev" },
          { label: "Open LiveDashboard",  href: "/dev/dashboard", hint: "/dev/dashboard" },
        ];

        var dialog = document.getElementById('cmdk-dialog');
        var input  = document.getElementById('cmdk-input');
        var list   = document.getElementById('cmdk-list');
        var empty  = document.getElementById('cmdk-empty');
        if (!dialog || !input || !list) return;

        var active = 0;
        var matches = ACTIONS.slice();

        function render(query) {
          var q = (query || '').trim().toLowerCase();
          matches = q
            ? ACTIONS.filter(function (a) {
                return (a.label + ' ' + a.hint).toLowerCase().indexOf(q) !== -1;
              })
            : ACTIONS.slice();

          empty.hidden = matches.length !== 0;
          list.innerHTML = matches.map(function (a, i) {
            return '<li role="option" data-href="' + a.href + '" data-i="' + i + '"' +
              ' class="cmdk-item flex items-center gap-3 px-4 py-2.5 cursor-pointer text-sm">' +
              '<span class="flex-1">' + escapeHtml(a.label) + '</span>' +
              '<span class="text-xs font-mono text-base-content/45">' + escapeHtml(a.hint) + '</span>' +
              '</li>';
          }).join('');
          active = 0;
          paint();
        }

        function paint() {
          var nodes = list.querySelectorAll('.cmdk-item');
          for (var i = 0; i < nodes.length; i++) {
            var on = i === active;
            nodes[i].classList.toggle('bg-base-content/8', on);
            nodes[i].setAttribute('aria-selected', on ? 'true' : 'false');
          }
        }

        function escapeHtml(s) {
          return String(s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
          });
        }

        function open()  { if (!dialog.open) { input.value = ''; render(''); dialog.showModal(); setTimeout(function () { input.focus(); }, 0); } }
        function close() { if (dialog.open) dialog.close(); }
        function go(i)   { var a = matches[i]; if (a) window.location.href = a.href; }

        document.addEventListener('keydown', function (e) {
          var mod = e.metaKey || e.ctrlKey;
          if (mod && (e.key === 'k' || e.key === 'K')) {
            e.preventDefault();
            dialog.open ? close() : open();
          }
        });

        input.addEventListener('input', function (e) { render(e.target.value); });

        input.addEventListener('keydown', function (e) {
          if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, matches.length - 1); paint(); }
          else if (e.key === 'ArrowUp')   { e.preventDefault(); active = Math.max(active - 1, 0); paint(); }
          else if (e.key === 'Enter')     { e.preventDefault(); go(active); }
        });

        list.addEventListener('click', function (e) {
          var li = e.target.closest('.cmdk-item');
          if (li) go(parseInt(li.dataset.i, 10));
        });

        list.addEventListener('mousemove', function (e) {
          var li = e.target.closest('.cmdk-item');
          if (li) { active = parseInt(li.dataset.i, 10); paint(); }
        });

        // Backdrop click closes (the <dialog> itself receives the click
        // when the user lands outside the inner panel).
        dialog.addEventListener('click', function (e) { if (e.target === dialog) close(); });
      })();
    </script>
    """
  end

  @doc """
  Provides dark vs light theme toggle based on themes defined in app.css.

  See <head> in root.html.heex which applies the theme before page load.
  """
  def theme_toggle(assigns) do
    ~H"""
    <div class="card relative flex flex-row items-center border-2 border-base-300 bg-base-300 rounded-full">
      <div class="absolute w-1/3 h-full rounded-full border-1 border-base-200 bg-base-100 brightness-200 left-0 [[data-theme=light]_&]:left-1/3 [[data-theme=dark]_&]:left-2/3 transition-[left]" />

      <button
        class="flex p-2 cursor-pointer w-1/3"
        phx-click={JS.dispatch("phx:set-theme")}
        data-phx-theme="system"
      >
        <.icon name="hero-computer-desktop-micro" class="size-4 opacity-75 hover:opacity-100" />
      </button>

      <button
        class="flex p-2 cursor-pointer w-1/3"
        phx-click={JS.dispatch("phx:set-theme")}
        data-phx-theme="light"
      >
        <.icon name="hero-sun-micro" class="size-4 opacity-75 hover:opacity-100" />
      </button>

      <button
        class="flex p-2 cursor-pointer w-1/3"
        phx-click={JS.dispatch("phx:set-theme")}
        data-phx-theme="dark"
      >
        <.icon name="hero-moon-micro" class="size-4 opacity-75 hover:opacity-100" />
      </button>
    </div>
    """
  end
end
