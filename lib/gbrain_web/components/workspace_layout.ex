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

  `current_membership` and `other_memberships` come from
  `GBrainWeb.LiveHelpers.on_mount(:assign_current_user, …)` — pass
  them through so the switcher can render. With both nil/empty the
  switcher still works; it just doesn't list other workspaces.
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
        <.workspace_switcher
          current_user={@current_user}
          current_org={@current_org}
          current_membership={@current_membership}
          other_memberships={@other_memberships}
        />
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
          Harnesses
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

        <%!-- Workspace switcher (mobile). Identity, current workspace, other workspaces, account links. --%>
        <section
          aria-labelledby="ws-switcher-mobile-heading"
          class="border-t border-base-content/15 pt-6 flex flex-col gap-4"
        >
          <h2 id="ws-switcher-mobile-heading" class="sr-only">Workspaces</h2>

          <div>
            <p class="display text-2xl">{@current_user.name || @current_user.email}</p>
            <p :if={@current_user.name} class="text-base text-base-content/55">
              {@current_user.email}
            </p>
          </div>

          <div :if={@current_org}>
            <p class="text-xs uppercase tracking-wide text-base-content/55">Current workspace</p>
            <p class="display text-xl mt-1">{@current_org.name}</p>
            <p :if={@current_membership} class="text-base text-base-content/55">
              {role_label(@current_membership.role)}
            </p>
          </div>

          <div :if={@other_memberships != []}>
            <p class="text-xs uppercase tracking-wide text-base-content/55">Switch workspace</p>
            <ul class="mt-2 flex flex-col gap-2">
              <li :for={m <- @other_memberships}>
                <.form for={%{}} action={~p"/workspace/switch"} method="post">
                  <input type="hidden" name="org_id" value={m.org.id} />
                  <button type="submit" class="w-full text-left py-2 hover:opacity-100 opacity-80">
                    <span class="display text-xl">{m.org.name}</span>
                    <span class="block text-base text-base-content/55">{role_label(m.role)}</span>
                  </button>
                </.form>
              </li>
            </ul>
          </div>

          <div class="flex flex-col gap-3 border-t border-base-content/15 pt-4">
            <.link navigate={~p"/workspace/account"} class="text-base opacity-80 hover:opacity-100">
              Manage account
            </.link>
            <.link href={~p"/session"} method="delete" class="text-base opacity-80 hover:opacity-100">
              Sign out
            </.link>
          </div>
        </section>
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

    <%!--
      Workspace switcher toggle (desktop). Same pattern as the mobile
      menu — `aria-expanded` on the button, the panel `hidden` until
      toggled, Escape + outside-click close, focus return.
    --%>
    <script>
      (function () {
        function getEls() {
          return {
            panel:  document.getElementById('ws-switcher-panel'),
            toggle: document.getElementById('ws-switcher-toggle')
          };
        }
        let lastFocused = null;

        function setOpen(open) {
          const { panel, toggle } = getEls();
          if (!panel || !toggle) return;
          if (open) {
            lastFocused = document.activeElement;
            panel.hidden = false;
            toggle.setAttribute('aria-expanded', 'true');
          } else {
            panel.hidden = true;
            toggle.setAttribute('aria-expanded', 'false');
            if (lastFocused && typeof lastFocused.focus === 'function') {
              lastFocused.focus();
            }
          }
        }

        window.toggleWsSwitcher = function () {
          const { panel } = getEls();
          if (!panel) return;
          setOpen(panel.hidden);
        };

        if (window.__wsSwitcherBound) return;
        window.__wsSwitcherBound = true;

        document.addEventListener('keydown', function (e) {
          const { panel } = getEls();
          if (e.key === 'Escape' && panel && !panel.hidden) setOpen(false);
        });

        // Outside click closes. Listen on document; check that the
        // event target isn't inside the panel or the toggle.
        document.addEventListener('click', function (e) {
          const { panel, toggle } = getEls();
          if (!panel || panel.hidden) return;
          if (panel.contains(e.target) || toggle.contains(e.target)) return;
          setOpen(false);
        });
      })();
    </script>
    """
  end

  # ── Workspace switcher (desktop) ────────────────────────────────────

  attr :current_user, :map, required: true
  attr :current_org, :map, default: nil
  attr :current_membership, :map, default: nil
  attr :other_memberships, :list, default: []

  defp workspace_switcher(assigns) do
    ~H"""
    <div class="relative">
      <button
        id="ws-switcher-toggle"
        type="button"
        aria-expanded="false"
        aria-controls="ws-switcher-panel"
        aria-haspopup="true"
        onclick="window.toggleWsSwitcher && window.toggleWsSwitcher()"
        class="flex items-center gap-1 opacity-70 hover:opacity-100"
      >
        <span>{@current_user.name || @current_user.email}</span>
        <span aria-hidden="true" class="text-xs opacity-70">▾</span>
      </button>

      <div
        id="ws-switcher-panel"
        role="menu"
        aria-labelledby="ws-switcher-toggle"
        hidden
        class="absolute right-0 top-full mt-3 w-72 z-40 bg-base-100 border border-base-content/15 shadow-lg rounded-lg overflow-hidden"
      >
        <%!-- Identity --%>
        <div class="px-4 py-3 border-b border-base-content/10">
          <p class="display text-base truncate">{@current_user.name || @current_user.email}</p>
          <p :if={@current_user.name} class="text-sm text-base-content/55 truncate">
            {@current_user.email}
          </p>
        </div>

        <%!-- Current workspace --%>
        <div :if={@current_org} class="px-4 py-3 border-b border-base-content/10">
          <p class="text-xs uppercase tracking-wide text-base-content/55">Current workspace</p>
          <p class="display text-base mt-1 truncate">{@current_org.name}</p>
          <p :if={@current_membership} class="text-sm text-base-content/55">
            {role_label(@current_membership.role)}
          </p>
        </div>

        <%!-- Switch to --%>
        <div :if={@other_memberships != []} class="border-b border-base-content/10">
          <p class="px-4 pt-3 pb-1 text-xs uppercase tracking-wide text-base-content/55">
            Switch workspace
          </p>
          <ul class="py-1" role="none">
            <li :for={m <- @other_memberships} role="none">
              <.form for={%{}} action={~p"/workspace/switch"} method="post">
                <input type="hidden" name="org_id" value={m.org.id} />
                <button
                  type="submit"
                  role="menuitem"
                  class="w-full text-left px-4 py-2 hover:bg-base-content/5"
                >
                  <span class="display text-sm truncate block">{m.org.name}</span>
                  <span class="block text-xs text-base-content/55">{role_label(m.role)}</span>
                </button>
              </.form>
            </li>
          </ul>
        </div>

        <%!-- Footer actions --%>
        <div class="py-1" role="none">
          <.link
            navigate={~p"/workspace/account"}
            role="menuitem"
            class="block px-4 py-2 text-sm hover:bg-base-content/5"
          >
            Manage account
          </.link>
          <.link
            href={~p"/session"}
            method="delete"
            role="menuitem"
            class="block px-4 py-2 text-sm hover:bg-base-content/5"
          >
            Sign out
          </.link>
        </div>
      </div>
    </div>
    """
  end

  defp role_label(:admin), do: "Admin"
  defp role_label(:member), do: "Member"
  defp role_label(other), do: to_string(other)
end
