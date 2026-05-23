defmodule GBrainWeb.Workspace.Layout do
  @moduledoc """
  Shared layout components for pages under the `/app` namespace
  (`GBrainWeb.Workspace.*` LiveViews). Keeps the user-facing app header
  consistent across AppLive, AccountLive, OrgDashboardLive — and
  whatever else lands on this side of the wall.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  @doc """
  The standard header for any /workspace page. Logo links to the
  current org's dashboard; "Team" links to the current org's members
  page; "Settings" (admins only) links to the org settings page; user
  name opens the workspace switcher, with sign-out and a link to
  `/workspace/account` inside it.

  Brand-link rule: from any workspace page **except** the org dashboard,
  the brand exits *into* the dashboard (the user's home base inside the
  org). When the user is already on the dashboard, the same click is a
  no-op visually — so the brand link there points outward to `/home`
  (the signed-in marketing surface). Pass `on_dashboard?={true}` from
  `OrgDashboardLive` to flip this. Pages without a `current_org` (like
  the org picker) always link to `/home`.

  `current_user_is_admin?` is computed by the parent LV (one DB hit on
  mount) rather than recomputed on every header render.

  `current_membership` and `other_memberships` arrive automatically
  from `GBrainWeb.LiveHelpers.on_mount(:assign_current_user, …)`.
  This component declares them so callers can pass them without
  triggering attr warnings, but the data itself is consumed on
  `/workspace/account` now that the mobile menu's workspace
  switcher moved there.
  """
  attr :current_user, :map, required: true
  attr :current_org, :map, default: nil
  attr :current_user_is_admin?, :boolean, default: false
  attr :current_membership, :map, default: nil
  attr :other_memberships, :list, default: []

  attr :on_dashboard?, :boolean,
    default: false,
    doc:
      "set by `OrgDashboardLive` to flip the brand link from the dashboard inward (default) to `/home`"

  def header(assigns) do
    ~H"""
    <header class="max-w-5xl mx-auto w-full px-6 pt-8">
      <%!--
        Single nav for both mobile and desktop. Stacks under the brand
        on narrow viewports (`flex-wrap`), sits on the same row at md+.
        No JS, no overlay, no `<details>` — every link is just a link.
      --%>
      <div class="flex flex-wrap items-baseline gap-x-6 gap-y-2 justify-between">
        <.link
          :if={@current_org && not @on_dashboard?}
          navigate={~p"/workspace/orgs/#{@current_org.id}"}
          class="display text-2xl tracking-tight opacity-70 hover:opacity-100"
        >
          gbrain
        </.link>
        <.link
          :if={is_nil(@current_org) || @on_dashboard?}
          navigate={~p"/home"}
          class="display text-2xl tracking-tight opacity-70 hover:opacity-100"
        >
          gbrain
        </.link>

        <nav
          aria-label="Primary"
          class="flex flex-wrap items-baseline gap-x-5 gap-y-2 text-sm"
        >
          <.link
            :if={@current_org}
            navigate={~p"/workspace/orgs/#{@current_org.id}/members"}
            class="opacity-70 hover:opacity-100 min-h-[44px] inline-flex items-center"
          >
            Team
          </.link>
          <.link
            :if={@current_org && @current_user_is_admin?}
            navigate={~p"/workspace/orgs/#{@current_org.id}/settings"}
            class="opacity-70 hover:opacity-100 min-h-[44px] inline-flex items-center"
          >
            Settings
          </.link>
          <.link
            navigate={~p"/workspace/account"}
            class="opacity-70 hover:opacity-100 min-h-[44px] inline-flex items-center"
          >
            {@current_user.name || @current_user.email}
          </.link>
        </nav>
      </div>
    </header>
    """
  end

  # The desktop user-menu used to live here as a JS-toggled popup
  # panel with workspace switching + sign-out actions. Replaced with
  # a plain `<.link>` to `/workspace/account`, which already surfaces
  # the same content (identity, workspaces list with switch buttons,
  # sign-out) as a real page. Less JS, better URL semantics, no
  # focus-management gymnastics. See
  # `lib/gbrain_web/live/workspace/account_live.ex`.
end
