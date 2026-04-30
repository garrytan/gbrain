defmodule GBrainWeb.Workspace.BrainSidebar.Components do
  @moduledoc """
  The brain-scoped left rail shared by every page under
  `/workspace/brains/:id/*` (chat, skills, …). One component so the
  shell stays identical across pages — only the active nav link
  changes.

  The status pill is rendered via `GBrainWeb.BrainComponents` —
  every page that shows a brain status routes through that module so
  pages can't drift on what "Running" or "Unreachable" looks like.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  import GBrainWeb.BrainComponents, only: [status_pill: 1]

  attr :user, :map, required: true
  attr :brain, :map, required: true
  attr :org, :map, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true, doc: "current page — :chat | :skills | :settings"

  def sidebar(assigns) do
    assigns = assign_new(assigns, :show_settings?, fn -> show_settings?(assigns) end)

    ~H"""
    <%!--
      Desktop: persistent left rail.
      Mobile: hidden. The companion <.mobile_brain_topbar /> renders a
      [ Menu ] button that opens the same content full-viewport.
    --%>
    <aside class="hidden md:flex w-60 shrink-0 border-r border-base-content/10 flex-col">
      <.brain_sidebar_inner
        brain={@brain}
        org={@org}
        status={@status}
        section={@section}
        show_settings?={@show_settings?}
      />
    </aside>
    """
  end

  @doc """
  Companion top bar for the chat/skills page on mobile. Shows the brain
  name + a labeled `[ Menu ]` button. Tapping opens the brain sidebar
  full-viewport (matching the workspace header pattern). Hidden on
  desktop where the sidebar is always visible.

  Use INSIDE `<main>` so the menu overlay stays scoped to the brain
  page and doesn't conflict with the workspace header overlay.
  """
  attr :user, :map, required: true
  attr :brain, :map, required: true
  attr :org, :map, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true

  def mobile_brain_topbar(assigns) do
    assigns = assign_new(assigns, :show_settings?, fn -> show_settings?(assigns) end)

    ~H"""
    <div class="md:hidden border-b border-base-content/10 px-5 py-3 flex items-center justify-between gap-3">
      <div class="min-w-0">
        <p class="text-[11px] text-base-content/55 truncate">
          <.link navigate={~p"/workspace/orgs/#{@org.id}"} class="hover:underline">
            {@org.name}
          </.link>
          <span class="opacity-50">· #{@brain.id}</span>
        </p>
        <p class="display text-base leading-tight truncate">{@brain.name}</p>
      </div>
      <button
        id="brain-menu-toggle"
        type="button"
        aria-expanded="false"
        aria-controls="brain-menu-overlay"
        class="brain-menu-btn grid place-items-center min-h-[44px] min-w-[88px] px-4 rounded-full border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors shrink-0"
        onclick="window.toggleBrainMenu && window.toggleBrainMenu()"
      >
        <span class="brain-menu-label brain-menu-label--menu col-start-1 row-start-1">Menu</span>
        <span class="brain-menu-label brain-menu-label--close col-start-1 row-start-1">Close</span>
      </button>
    </div>

    <div
      id="brain-menu-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Brain navigation"
      hidden
      class="md:hidden fixed inset-0 z-50 bg-base-100 overflow-y-auto"
    >
      <div class="px-5 py-3 border-b border-base-content/10">
        <button
          type="button"
          aria-label="Close menu"
          class="ml-auto grid place-items-center min-h-[44px] min-w-[88px] px-4 rounded-full border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
          onclick="window.toggleBrainMenu && window.toggleBrainMenu()"
        >
          Close
        </button>
      </div>
      <div class="flex flex-col">
        <.brain_sidebar_inner
          brain={@brain}
          org={@org}
          status={@status}
          section={@section}
          show_settings?={@show_settings?}
        />
      </div>
    </div>

    <style>
      .brain-menu-label { transition: opacity 180ms ease, transform 180ms ease; }
      .brain-menu-btn .brain-menu-label--close { opacity: 0; transform: translateY(4px); }
      .brain-menu-btn[aria-expanded="true"] .brain-menu-label--menu { opacity: 0; transform: translateY(-4px); }
      .brain-menu-btn[aria-expanded="true"] .brain-menu-label--close { opacity: 1; transform: translateY(0); }
    </style>

    <script>
      (function () {
        // Re-resolve on every call: LiveView replaces the brain header
        // DOM on navigations, so any captured-in-closure element ends
        // up detached and silently no-ops when the user clicks.
        function getEls() {
          return {
            overlay: document.getElementById('brain-menu-overlay'),
            toggle:  document.getElementById('brain-menu-toggle')
          };
        }
        let lastFocused = null;

        function setOpen(open) {
          const { overlay, toggle } = getEls();
          if (!overlay || !toggle) return;
          if (open) {
            lastFocused = document.activeElement;
            overlay.hidden = false;
            toggle.setAttribute('aria-expanded', 'true');
            document.body.style.overflow = 'hidden';
          } else {
            overlay.hidden = true;
            toggle.setAttribute('aria-expanded', 'false');
            document.body.style.overflow = '';
            if (lastFocused && typeof lastFocused.focus === 'function') {
              lastFocused.focus();
            }
          }
        }

        window.toggleBrainMenu = function () {
          const { overlay } = getEls();
          if (!overlay) return;
          setOpen(overlay.hidden);
        };

        if (window.__brainMenuKeyBound) return;
        window.__brainMenuKeyBound = true;
        document.addEventListener('keydown', function (e) {
          const { overlay } = getEls();
          if (e.key === 'Escape' && overlay && !overlay.hidden) setOpen(false);
        });
      })();
    </script>
    """
  end

  attr :brain, :map, required: true
  attr :org, :map, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true
  attr :show_settings?, :boolean, default: false

  defp brain_sidebar_inner(assigns) do
    ~H"""
    <%!--
      The rail leads with the brain itself: org · #id, then the
      brain name (clickable — takes you back out to /workspace),
      then the status pill. No "gbrain" wordmark up top, no user
      name at the bottom — the cmd+K palette covers identity-
      related actions, and the workspace dashboard is one click
      away on the brain name.
    --%>
    <div class="px-6 pt-8">
      <p class="text-[11px] text-base-content/55 leading-tight">
        <.link
          navigate={~p"/workspace/orgs/#{@org.id}"}
          class="hover:underline hover:text-base-content/80"
        >
          {@org.name}
        </.link>
        <span class="opacity-50">· #{@brain.id}</span>
      </p>
      <.link
        navigate={~p"/workspace"}
        title="Back to all brains"
        class="display text-2xl tracking-tight leading-tight break-words mt-1 block opacity-90 hover:opacity-100 transition-opacity"
      >
        {@brain.name}
      </.link>
      <.status_pill status={@status} class="mt-2 text-[11px]" />
    </div>

    <nav class="px-3 mt-6 flex-1 min-h-0 flex flex-col gap-0.5 text-sm">
      <.nav_link
        navigate={~p"/workspace/brains/#{@brain.id}/chat"}
        active?={@section == :chat}
      >
        Chat
      </.nav_link>
      <.nav_link
        navigate={~p"/workspace/brains/#{@brain.id}/skills"}
        active?={@section == :skills}
      >
        Skills
      </.nav_link>
      <.nav_link
        :if={@show_settings?}
        navigate={~p"/workspace/brains/#{@brain.id}/settings"}
        active?={@section == :settings}
      >
        Settings
      </.nav_link>
    </nav>
    """
  end

  attr :navigate, :string, required: true
  attr :active?, :boolean, required: true
  slot :inner_block, required: true

  defp nav_link(assigns) do
    ~H"""
    <.link
      navigate={@navigate}
      class={[
        "px-3 py-1.5 rounded transition-colors",
        if(@active?,
          do: "bg-base-content/5 text-base-content",
          else: "text-base-content/60 hover:text-base-content hover:bg-base-content/5"
        )
      ]}
    >
      {render_slot(@inner_block)}
    </.link>
    """
  end

  # Settings is admin-only because the only thing on the page right now
  # is the destruction Danger Zone. When member-safe settings land
  # (notification prefs, display options), this gate moves into the
  # Settings page itself and the link shows for everyone.
  defp show_settings?(%{user: user, brain: %{org_id: org_id}}) when not is_nil(user) do
    case GBrain.Orgs.get(org_id) do
      %GBrain.Orgs.Org{} = org -> GBrain.Orgs.admin?(org, user)
      _ -> false
    end
  end

  defp show_settings?(_), do: false
end
