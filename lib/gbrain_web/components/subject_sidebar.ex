defmodule GBrainWeb.Workspace.SubjectSidebar.Components do
  @moduledoc """
  Shared left-rail shell for any "subject-scoped" workspace page —
  agents (Harness) and brains (Memory) today, future product units
  tomorrow. Renders:

    * subject name (linking back to `/workspace`)
    * status pill (atom routed through `HarnessComponents.status_pill/1`)
    * a vertical nav block driven by a list of `%{label, navigate,
      section}` items
    * a user footer (account link)

  Plus a companion mobile topbar that opens the same content
  full-viewport.

  Per-product wrappers (`HarnessSidebar.Components`,
  `MemorySidebar.Components`) collapse into thin helpers that pass
  the right nav config — the visual + a11y machinery only lives
  here.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  import GBrainWeb.HarnessComponents, only: [status_pill: 1]

  @typedoc """
  Nav item shape: an atom-keyed map. `:section` is matched against
  the page's current section to mark the active link; `:label` is
  the visible string; `:navigate` is the LiveView push-navigate URL.
  """
  @type nav_item :: %{section: atom(), label: String.t(), navigate: String.t()}

  attr :user, :map, required: true

  attr :subject, :map,
    required: true,
    doc: "struct with :id and :name (Harness or Memory)"

  attr :back_path, :string, required: true, doc: "where the subject-name link goes"
  attr :back_title, :string, required: true, doc: "title= attr for the back link"
  attr :status, :atom, required: true
  attr :section, :atom, required: true

  attr :nav, :list,
    required: true,
    doc: "list of %{section:, label:, navigate:} maps"

  attr :menu_id_prefix, :string,
    default: "subject",
    doc: "prefix for mobile menu DOM IDs + JS hooks"

  def sidebar(assigns) do
    ~H"""
    <%!--
      Desktop: persistent left rail.
      Mobile: hidden. The companion <.mobile_topbar /> renders a
      [ Menu ] button that opens the same content full-viewport.
    --%>
    <aside class="hidden md:flex w-60 shrink-0 border-r border-base-content/10 flex-col">
      <.sidebar_inner
        user={@user}
        subject={@subject}
        back_path={@back_path}
        back_title={@back_title}
        status={@status}
        section={@section}
        nav={@nav}
      />
    </aside>
    """
  end

  attr :user, :map, required: true
  attr :subject, :map, required: true
  attr :back_path, :string, required: true
  attr :back_title, :string, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true
  attr :nav, :list, required: true

  attr :menu_id_prefix, :string,
    default: "subject",
    doc: "prefix for mobile menu DOM IDs"

  attr :menu_aria_label, :string,
    default: "Navigation",
    doc: "screen-reader label for the mobile menu overlay"

  def mobile_topbar(assigns) do
    ~H"""
    <div class="md:hidden border-b border-base-content/10 px-5 py-3 flex items-center justify-between gap-3">
      <div class="min-w-0">
        <p class="display text-base leading-tight truncate">{@subject.name}</p>
      </div>
      <button
        id={"#{@menu_id_prefix}-menu-toggle"}
        type="button"
        aria-expanded="false"
        aria-controls={"#{@menu_id_prefix}-menu-overlay"}
        class={"#{@menu_id_prefix}-menu-btn grid place-items-center min-h-[44px] min-w-[88px] px-4 rounded-full border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors shrink-0"}
        onclick={"window.gbrainSidebar && window.gbrainSidebar.toggle('#{@menu_id_prefix}')"}
      >
        <span class={"#{@menu_id_prefix}-menu-label #{@menu_id_prefix}-menu-label--menu col-start-1 row-start-1"}>
          Menu
        </span>
        <span class={"#{@menu_id_prefix}-menu-label #{@menu_id_prefix}-menu-label--close col-start-1 row-start-1"}>
          Close
        </span>
      </button>
    </div>

    <div
      id={"#{@menu_id_prefix}-menu-overlay"}
      role="dialog"
      aria-modal="true"
      aria-label={@menu_aria_label}
      hidden
      class="md:hidden fixed inset-0 z-50 bg-base-100 flex flex-col"
    >
      <div class="shrink-0 px-5 py-3 border-b border-base-content/10">
        <button
          type="button"
          aria-label="Close menu"
          class="ml-auto grid place-items-center min-h-[44px] min-w-[88px] px-4 rounded-full border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
          onclick={"window.gbrainSidebar && window.gbrainSidebar.toggle('#{@menu_id_prefix}')"}
        >
          Close
        </button>
      </div>
      <div class="flex-1 flex flex-col overflow-y-auto">
        <.sidebar_inner
          user={@user}
          subject={@subject}
          back_path={@back_path}
          back_title={@back_title}
          status={@status}
          section={@section}
          nav={@nav}
        />
      </div>
    </div>

    <style>
      <%= mobile_topbar_css(@menu_id_prefix) %>
    </style>

    <script>
      <%= mobile_topbar_js(@menu_id_prefix) |> Phoenix.HTML.raw() %>
    </script>
    """
  end

  attr :user, :map, required: true
  attr :subject, :map, required: true
  attr :back_path, :string, required: true
  attr :back_title, :string, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true
  attr :nav, :list, required: true

  defp sidebar_inner(assigns) do
    ~H"""
    <div class="px-6 pt-8">
      <.link
        navigate={@back_path}
        title={@back_title}
        class="display text-2xl tracking-tight leading-tight break-words block opacity-90 hover:opacity-100 transition-opacity"
      >
        {@subject.name}
      </.link>
      <.status_pill status={@status} class="mt-1 text-[11px]" />
    </div>

    <nav class="px-3 mt-6 flex-1 min-h-0 flex flex-col gap-0.5 text-sm">
      <.nav_link
        :for={item <- @nav}
        navigate={item.navigate}
        active?={@section == item.section}
      >
        {item.label}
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

  # The mobile topbar's CSS + JS need a unique prefix so two subject
  # menus could in theory coexist on a page (they don't today, but
  # this avoids global name collisions). Built as plain strings so we
  # can interpolate the prefix.
  defp mobile_topbar_css(prefix) do
    """
    .#{prefix}-menu-label { transition: opacity 180ms ease, transform 180ms ease; }
    .#{prefix}-menu-btn .#{prefix}-menu-label--close { opacity: 0; transform: translateY(4px); }
    .#{prefix}-menu-btn[aria-expanded="true"] .#{prefix}-menu-label--menu { opacity: 0; transform: translateY(-4px); }
    .#{prefix}-menu-btn[aria-expanded="true"] .#{prefix}-menu-label--close { opacity: 1; transform: translateY(0); }
    """
  end

  # Idempotent global helper. The same script is emitted on every
  # subject page; the `__gbrainSidebarBound` guard ensures we only
  # bind once per document. Multiple sidebars (different prefixes)
  # share the same toggle/escape machinery — disambiguated only by
  # the DOM IDs they pass in.
  defp mobile_topbar_js(_prefix) do
    """
    (function () {
      if (window.__gbrainSidebarBound) return;
      window.__gbrainSidebarBound = true;

      var lastFocused = null;

      function getEls(prefix) {
        return {
          overlay: document.getElementById(prefix + '-menu-overlay'),
          toggle:  document.getElementById(prefix + '-menu-toggle')
        };
      }

      function setOpen(prefix, open) {
        var els = getEls(prefix);
        if (!els.overlay || !els.toggle) return;
        if (open) {
          lastFocused = document.activeElement;
          els.overlay.hidden = false;
          els.toggle.setAttribute('aria-expanded', 'true');
          document.body.style.overflow = 'hidden';
        } else {
          els.overlay.hidden = true;
          els.toggle.setAttribute('aria-expanded', 'false');
          document.body.style.overflow = '';
          if (lastFocused && typeof lastFocused.focus === 'function') {
            lastFocused.focus();
          }
        }
      }

      window.gbrainSidebar = {
        toggle: function (prefix) {
          var overlay = document.getElementById(prefix + '-menu-overlay');
          if (!overlay) return;
          setOpen(prefix, overlay.hidden);
        }
      };

      document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape') return;
        // Close the first open subject menu we find.
        var overlays = document.querySelectorAll('[id$="-menu-overlay"]');
        for (var i = 0; i < overlays.length; i++) {
          if (!overlays[i].hidden) {
            var prefix = overlays[i].id.replace(/-menu-overlay$/, '');
            setOpen(prefix, false);
            return;
          }
        }
      });
    })();
    """
  end
end
