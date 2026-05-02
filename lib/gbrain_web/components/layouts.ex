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
  Tab-title prefix used by `root.html.heex`. `"🚧 "` in dev, empty
  in every other build. Concatenated onto the LiveView's
  `page_title` assign so set-titles still get the prefix
  (`live_title`'s `prefix:` attribute is dropped when `page_title`
  is nil, which is why we don't use it).

  Construction emoji is universally readable as "this is unfinished
  / not the real thing" across browsers + screen readers, scans
  faster than `[DEV]` in a tab list, and pairs visually with the
  amber-dot favicon.
  """
  def title_prefix, do: if(@dev_routes?, do: "🚧 ", else: "")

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
          <img src={~p"/images/logo.svg"} width="36" alt="" />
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

    <main id="main-content" class="px-4 py-20 sm:px-6 lg:px-8">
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

  @doc """
  Dev-only status bar. Read-only — branch + workspace + current
  identity. Toggled on/off via the cmd+K palette ("Toggle dev
  toolbar"); off by default and not rendered at all when off, so
  there's no flicker, no floating fallback, nothing.

  Identity-switching, role-switching, sign-in/sign-out — all in
  cmd+K (`GBrainWeb.Dev.Tools`). The bar is just a passive
  diagnostic surface for when you want it visible.
  """
  attr :current_user, :any, default: nil
  attr :current_org, :any, default: nil

  def dev_toolbar(assigns) do
    assigns =
      assigns
      |> Phoenix.Component.assign_new(:branch, fn -> GBrainWeb.DevInfo.git_branch() end)
      |> Phoenix.Component.assign_new(:workspace, fn -> GBrainWeb.DevInfo.workspace_name() end)
      |> Phoenix.Component.assign_new(:role, fn ->
        case {assigns[:current_user], assigns[:current_org]} do
          {%{} = u, %{} = o} ->
            case GBrain.Orgs.membership(o, u) do
              %{role: r} -> r
              _ -> nil
            end

          _ ->
            nil
        end
      end)

    ~H"""
    <div
      class="bg-neutral text-neutral-content px-3 py-1 flex items-center justify-between text-xs"
      data-testid="dev-toolbar"
    >
      <div class="flex items-center gap-3">
        <span class="bg-green-600 text-white px-1.5 py-0.5 rounded text-[10px] font-bold tracking-wide">
          DEV
        </span>
        <span class="font-mono text-[11px] opacity-80">{@branch}</span>
        <span class="text-[11px] opacity-60">{@workspace}</span>
      </div>

      <div class="flex items-center gap-2 text-[11px]">
        <span
          :if={@current_user}
          class="opacity-80"
        >
          {@current_user.email}
        </span>
        <span
          :if={@current_org}
          class="opacity-80 px-1.5 py-0.5 rounded bg-neutral-content/10"
        >
          {@current_org.name}{if @role, do: " · #{@role}"}
        </span>
        <span class="opacity-50">
          <kbd class="font-mono px-1 py-0.5 rounded border border-neutral-content/30">⌘K</kbd> to hide
        </span>
      </div>
    </div>
    """
  end

  @doc """
  Whether the dev toolbar is currently shown for this connection.
  Stored in the session and flipped by `DevController.toggle_toolbar/2`
  via the cmd+K palette. Default off — start clean every session.

  Takes the conn (always available in `root.html.heex`'s dead render).
  Tolerates a nil/socket fallback for safety; the gate above already
  short-circuits via `dev_routes?/0` in non-dev builds.
  """
  def dev_toolbar_shown?(%Plug.Conn{} = conn),
    do: Plug.Conn.get_session(conn, :dev_toolbar_shown) == true

  def dev_toolbar_shown?(_), do: false
end
