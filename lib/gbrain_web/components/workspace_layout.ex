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
  name links to /workspace/account; sign-out is a delete to /session.

  Brand-link rule: from any workspace page **except** the org dashboard,
  the brand exits *into* the dashboard (the user's home base inside the
  org). When the user is already on the dashboard, the same click is a
  no-op visually — so the brand link there points outward to `/home`
  (the signed-in marketing surface). Pass `on_dashboard?={true}` from
  `OrgDashboardLive` to flip this. Pages without a `current_org` (like
  the org picker) always link to `/home`.

  `current_user_is_admin?` is computed by the parent LV (one DB hit on
  mount) rather than recomputed on every header render.
  """
  attr :current_user, :map, required: true
  attr :current_org, :map, default: nil
  attr :current_user_is_admin?, :boolean, default: false

  attr :on_dashboard?, :boolean,
    default: false,
    doc:
      "set by `OrgDashboardLive` to flip the brand link from the dashboard inward (default) to `/home`"

  def header(assigns) do
    ~H"""
    <header class="max-w-5xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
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

      <%!-- Desktop nav: ≥md --%>
      <div class="hidden md:flex items-center gap-5 text-sm">
        <.link
          :if={@current_org}
          navigate={~p"/workspace/orgs/#{@current_org.id}/members"}
          class="opacity-70 hover:opacity-100"
        >
          Team
        </.link>
        <.link
          :if={@current_org && @current_user_is_admin?}
          navigate={~p"/workspace/orgs/#{@current_org.id}/settings"}
          class="opacity-70 hover:opacity-100"
        >
          Settings
        </.link>
        <.link
          navigate={~p"/workspace/account"}
          class="opacity-70 hover:opacity-100"
        >
          {@current_user.name || @current_user.email}
        </.link>
        <.link
          href={~p"/session"}
          method="delete"
          class="opacity-40 hover:opacity-100"
        >
          Sign out
        </.link>
      </div>

      <%!--
        Mobile menu toggle. Outline button; the "Menu" / "Close" labels
        live as two absolutely-stacked spans and crossfade based on
        `aria-expanded`. Same button toggles both states; the close
        button inside the overlay just delegates to this one's click.
        Escape closes; focus returns to the toggle.
      --%>
      <button
        id="ws-menu-toggle"
        type="button"
        aria-expanded="false"
        aria-controls="ws-menu-overlay"
        class="ws-menu-btn md:hidden grid place-items-center min-h-[44px] min-w-[88px] px-4 rounded-full border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
        onclick="window.toggleWsMenu && window.toggleWsMenu()"
      >
        <span class="ws-menu-label ws-menu-label--menu col-start-1 row-start-1">Menu</span>
        <span class="ws-menu-label ws-menu-label--close col-start-1 row-start-1">Close</span>
      </button>
    </header>

    <div
      id="ws-menu-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Site navigation"
      hidden
      class="md:hidden fixed inset-0 z-50 bg-base-100 overflow-y-auto"
    >
      <header class="max-w-5xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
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
        <button
          type="button"
          aria-label="Close menu"
          class="grid place-items-center min-h-[44px] min-w-[88px] px-4 rounded-full border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
          onclick="window.toggleWsMenu && window.toggleWsMenu()"
        >
          Close
        </button>
      </header>

      <nav
        aria-label="Primary"
        class="max-w-5xl mx-auto w-full px-6 pt-16 pb-16 flex flex-col gap-8"
      >
        <.link
          :if={@current_org}
          navigate={~p"/workspace/orgs/#{@current_org.id}"}
          class="display text-3xl tracking-tight opacity-80 hover:opacity-100"
        >
          Brains
        </.link>
        <.link
          :if={@current_org}
          navigate={~p"/workspace/orgs/#{@current_org.id}/members"}
          class="display text-3xl tracking-tight opacity-80 hover:opacity-100"
        >
          Team
        </.link>
        <.link
          :if={@current_org && @current_user_is_admin?}
          navigate={~p"/workspace/orgs/#{@current_org.id}/settings"}
          class="display text-3xl tracking-tight opacity-80 hover:opacity-100"
        >
          Settings
        </.link>
        <.link
          navigate={~p"/workspace/account"}
          class="display text-3xl tracking-tight opacity-80 hover:opacity-100"
        >
          {@current_user.name || @current_user.email}
        </.link>
        <.link
          href={~p"/session"}
          method="delete"
          class="display text-3xl tracking-tight opacity-50 hover:opacity-100"
        >
          Sign out
        </.link>
      </nav>
    </div>

    <%!--
      Crossfade between Menu / Close. Two spans stacked in the same
      grid cell; the CSS keys off `aria-expanded` on the button itself,
      so the JS only manipulates that attribute (no innerText juggling).
    --%>
    <style>
      .ws-menu-label { transition: opacity 180ms ease, transform 180ms ease; }
      .ws-menu-btn .ws-menu-label--close { opacity: 0; transform: translateY(4px); }
      .ws-menu-btn[aria-expanded="true"] .ws-menu-label--menu { opacity: 0; transform: translateY(-4px); }
      .ws-menu-btn[aria-expanded="true"] .ws-menu-label--close { opacity: 1; transform: translateY(0); }
    </style>

    <%!--
      Toggle wiring. Inline so it works on dead views too. Single source
      of truth: ARIA state + overlay visibility + body scroll lock +
      focus return.
    --%>
    <script>
      (function () {
        // Re-resolve elements on every call: LiveView replaces the
        // header on navigations, so any captured-in-closure node
        // ends up detached and silently no-ops when the user clicks.
        function getEls() {
          return {
            overlay: document.getElementById('ws-menu-overlay'),
            toggle:  document.getElementById('ws-menu-toggle')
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

        window.toggleWsMenu = function () {
          const { overlay } = getEls();
          if (!overlay) return;
          setOpen(overlay.hidden);
        };

        if (window.__wsMenuKeyBound) return;
        window.__wsMenuKeyBound = true;
        document.addEventListener('keydown', function (e) {
          const { overlay } = getEls();
          if (e.key === 'Escape' && overlay && !overlay.hidden) setOpen(false);
        });
      })();
    </script>
    """
  end
end
