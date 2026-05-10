defmodule GBrainWeb.Workspace.MemorySidebar.Components do
  @moduledoc """
  The brain-scoped left rail shared by every page under
  `/workspace/brains/:id/*` (notes, connections, settings). One
  component so the shell stays identical across pages — only the
  active nav link changes.

  Mirror of `GBrainWeb.Workspace.HarnessSidebar.Components` for the
  Memory product unit. Status comes from `Memories.derive_status/2`
  and renders through the same `HarnessComponents.status_pill/1`
  primitive so the visual vocabulary stays consistent across both
  product units.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  import GBrainWeb.HarnessComponents, only: [status_pill: 1]

  attr :user, :map, required: true
  attr :memory, :map, required: true
  attr :status, :atom, required: true

  attr :section, :atom,
    required: true,
    doc: "current page — :notes | :connections | :settings"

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
        user={@user}
        memory={@memory}
        status={@status}
        section={@section}
        show_settings?={@show_settings?}
      />
    </aside>
    """
  end

  @doc """
  Companion top bar for brain pages on mobile. Shows the brain name +
  a labeled `[ Menu ]` button. Tapping opens the brain sidebar
  full-viewport. Hidden on desktop where the sidebar is always
  visible.

  Use INSIDE `<main>` so the menu overlay stays scoped to the brain
  page and doesn't conflict with the workspace header overlay.
  """
  attr :user, :map, required: true
  attr :memory, :map, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true

  def mobile_brain_topbar(assigns) do
    assigns = assign_new(assigns, :show_settings?, fn -> show_settings?(assigns) end)

    ~H"""
    <div class="md:hidden border-b border-base-content/10 px-5 py-3 flex items-center justify-between gap-3">
      <div class="min-w-0">
        <p class="display text-base leading-tight truncate">{@memory.name}</p>
      </div>
      <button
        id="memory-menu-toggle"
        type="button"
        aria-expanded="false"
        aria-controls="memory-menu-overlay"
        class="memory-menu-btn grid place-items-center min-h-[44px] min-w-[88px] px-4 rounded-full border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors shrink-0"
        onclick="window.toggleMemoryMenu && window.toggleMemoryMenu()"
      >
        <span class="memory-menu-label memory-menu-label--menu col-start-1 row-start-1">Menu</span>
        <span class="memory-menu-label memory-menu-label--close col-start-1 row-start-1">Close</span>
      </button>
    </div>

    <div
      id="memory-menu-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Brain navigation"
      hidden
      class="md:hidden fixed inset-0 z-50 bg-base-100 flex flex-col"
    >
      <div class="shrink-0 px-5 py-3 border-b border-base-content/10">
        <button
          type="button"
          aria-label="Close menu"
          class="ml-auto grid place-items-center min-h-[44px] min-w-[88px] px-4 rounded-full border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
          onclick="window.toggleMemoryMenu && window.toggleMemoryMenu()"
        >
          Close
        </button>
      </div>
      <div class="flex-1 flex flex-col overflow-y-auto">
        <.brain_sidebar_inner
          user={@user}
          memory={@memory}
          status={@status}
          section={@section}
          show_settings?={@show_settings?}
        />
      </div>
    </div>

    <style>
      .memory-menu-label { transition: opacity 180ms ease, transform 180ms ease; }
      .memory-menu-btn .memory-menu-label--close { opacity: 0; transform: translateY(4px); }
      .memory-menu-btn[aria-expanded="true"] .memory-menu-label--menu { opacity: 0; transform: translateY(-4px); }
      .memory-menu-btn[aria-expanded="true"] .memory-menu-label--close { opacity: 1; transform: translateY(0); }
    </style>

    <script>
      (function () {
        function getEls() {
          return {
            overlay: document.getElementById('memory-menu-overlay'),
            toggle:  document.getElementById('memory-menu-toggle')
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

        window.toggleMemoryMenu = function () {
          const { overlay } = getEls();
          if (!overlay) return;
          setOpen(overlay.hidden);
        };

        if (window.__memoryMenuKeyBound) return;
        window.__memoryMenuKeyBound = true;
        document.addEventListener('keydown', function (e) {
          const { overlay } = getEls();
          if (e.key === 'Escape' && overlay && !overlay.hidden) setOpen(false);
        });
      })();
    </script>
    """
  end

  attr :user, :map, required: true
  attr :memory, :map, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true
  attr :show_settings?, :boolean, default: false

  defp brain_sidebar_inner(assigns) do
    ~H"""
    <div class="px-6 pt-8">
      <.link
        navigate={~p"/workspace"}
        title="Back to all brains"
        class="display text-2xl tracking-tight leading-tight break-words block opacity-90 hover:opacity-100 transition-opacity"
      >
        {@memory.name}
      </.link>
      <.status_pill status={@status} class="mt-2 text-[11px]" />
    </div>

    <nav class="px-3 mt-6 flex-1 min-h-0 flex flex-col gap-0.5 text-sm">
      <.nav_link
        navigate={~p"/workspace/brains/#{@memory.id}/notes"}
        active?={@section == :notes}
      >
        Notes
      </.nav_link>
      <.nav_link
        navigate={~p"/workspace/brains/#{@memory.id}/connections"}
        active?={@section == :connections}
      >
        Connections
      </.nav_link>
      <.nav_link
        :if={@show_settings?}
        navigate={~p"/workspace/brains/#{@memory.id}/settings"}
        active?={@section == :settings}
      >
        Settings
      </.nav_link>
    </nav>

    <.link
      navigate={~p"/workspace/account"}
      title="Account settings"
      class="block px-6 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] border-t border-base-content/10 hover:bg-base-content/5 transition-colors"
    >
      <p class="text-sm leading-tight truncate text-base-content/80">
        {@user.name || @user.email}
      </p>
      <p :if={@user.name} class="text-[11px] text-base-content/50 truncate mt-0.5">
        {@user.email}
      </p>
    </.link>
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

  # Same admin gate as the harness sidebar — Settings holds the destroy
  # Danger Zone today and member-only access would let anyone trigger it.
  defp show_settings?(%{user: user, memory: %{org_id: org_id}}) when not is_nil(user) do
    case GBrain.Orgs.get(org_id) do
      %GBrain.Orgs.Org{} = org -> GBrain.Orgs.admin?(org, user)
      _ -> false
    end
  end

  defp show_settings?(_), do: false
end
