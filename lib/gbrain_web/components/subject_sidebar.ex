defmodule GBrainWeb.Workspace.SubjectSidebar.Components do
  @moduledoc """
  Shared left-rail shell for any "subject-scoped" workspace page —
  Harness today, future product units tomorrow. Renders:

    * subject name (linking back to `/workspace`)
    * status pill (atom routed through `HarnessComponents.status_pill/1`)
    * a vertical nav block driven by a list of `%{label, navigate,
      section}` items
    * a user footer (account link)

  Plus a companion mobile topbar that opens the same content
  full-viewport.

  Per-product wrappers (`HarnessSidebar.Components`) collapse into
  thin helpers that pass the right nav config — the visual + a11y
  machinery only lives here.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  import GBrainWeb.CoreComponents, only: [icon: 1]

  import GBrainWeb.HarnessComponents,
    only: [status_pill: 1, status_dot_class: 1, status_label: 1]

  @typedoc """
  Nav item shape: an atom-keyed map. `:section` is matched against
  the page's current section to mark the active link (equality, so
  tuples like `{:chat, 42}` work too); `:label` is the visible
  string; `:navigate` is the LiveView push-navigate URL.
  """
  @type nav_item :: %{section: term(), label: String.t(), navigate: String.t()}

  @typedoc """
  A group of nav items rendered under a small uppercase label.
  Discriminator vs `nav_item`: presence of `:items` means group.
  `:label` may be nil to render an unlabeled cluster (rare).
  """
  @type nav_group :: %{label: String.t() | nil, items: [nav_item()]}

  attr :user, :map, required: true

  attr :subject, :map,
    required: true,
    doc: "struct with :id and :name (Harness)"

  attr :back_path, :string, required: true, doc: "where the subject-name link goes"
  attr :back_title, :string, required: true, doc: "title= attr for the back link"
  attr :status, :atom, required: true
  attr :section, :any, required: true

  attr :nav, :list,
    required: true,
    doc:
      "mixed list: either a %{section:, label:, navigate:} item or a %{label:, items: [...]} group"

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
  attr :section, :any, required: true
  attr :nav, :list, required: true

  attr :title, :string,
    default: nil,
    doc:
      "override the headline displayed in the topbar. Defaults to `subject.name`. Use to surface the active sub-context (e.g., the current chat name) when the subject (e.g., the brain) is secondary."

  attr :subtitle, :string,
    default: nil,
    doc:
      "small line under the headline. Rendered with the status pill alongside. Typically the subject name when `title` is set to the sub-context."

  attr :menu_id_prefix, :string,
    default: "subject",
    doc: "prefix for mobile menu DOM IDs"

  attr :menu_aria_label, :string,
    default: "Navigation",
    doc: "screen-reader label for the mobile menu overlay"

  def mobile_topbar(assigns) do
    ~H"""
    <%!-- The whole title block IS the menu toggle on mobile. The
          topbar stays visible ABOVE the overlay (z-[60] beats the
          overlay's z-50) so the channel name + brain status never
          shift when nav opens — the same topbar that opened the
          overlay closes it. The chevron flips to an X when expanded
          so the "tap to close" affordance is obvious. --%>
    <button
      id={"#{@menu_id_prefix}-menu-toggle"}
      type="button"
      aria-expanded="false"
      aria-controls={"#{@menu_id_prefix}-menu-overlay"}
      aria-label="Open navigation"
      class="md:hidden w-full border-b border-base-content/10 px-5 py-3 flex items-center justify-between gap-3 text-left hover:bg-base-content/5 transition-colors relative z-[60] bg-base-100"
      onclick={"window.gbrainSidebar && window.gbrainSidebar.toggle('#{@menu_id_prefix}')"}
    >
      <span class="min-w-0 flex-1">
        <span class="display text-base leading-tight truncate block">
          {@title || @subject.name}
        </span>
        <span
          :if={@subtitle}
          class="mt-0.5 text-sm text-base-content/55 truncate flex items-center gap-2"
        >
          <span class={[
            "inline-block w-1.5 h-1.5 rounded-full shrink-0",
            status_dot_class(@status)
          ]}>
          </span>
          <span class="truncate">
            {@subtitle}
            <span class="text-base-content/40">· {status_label(@status)}</span>
          </span>
        </span>
      </span>
      <%!-- Closed: subtle chevron, hints "tap to open." Open: a
            bordered "Close" pill — labeled, so it's unambiguous
            that tapping returns you to chat. Both live in the same
            slot; CSS hides the inactive one based on aria-expanded.
            Avoids the flicker of a conditional re-render. --%>
      <span class="shrink-0 flex items-center">
        <.icon
          name="hero-chevron-down"
          class="size-4 text-base-content/45 menu-toggle-icon-closed"
        />
        <span class="menu-toggle-icon-open inline-flex items-center gap-1.5 min-h-[36px] px-3 rounded-full border border-base-content/30 text-sm font-medium text-base-content/80 bg-base-100">
          <.icon name="hero-x-mark" class="size-4" /> Close
        </span>
      </span>
    </button>

    <div
      id={"#{@menu_id_prefix}-menu-overlay"}
      role="dialog"
      aria-modal="true"
      aria-label={@menu_aria_label}
      hidden
      class="md:hidden fixed inset-0 z-50 bg-base-100 flex flex-col pt-[68px]"
    >
      <div class="flex-1 flex flex-col overflow-y-auto">
        <.sidebar_inner
          user={@user}
          subject={@subject}
          back_path={@back_path}
          back_title={@back_title}
          status={@status}
          section={@section}
          nav={@nav}
          show_header={false}
        />
      </div>
    </div>
    """
  end

  attr :user, :map, required: true
  attr :subject, :map, required: true
  attr :back_path, :string, required: true
  attr :back_title, :string, required: true
  attr :status, :atom, required: true
  attr :section, :any, required: true
  attr :nav, :list, required: true

  attr :show_header, :boolean,
    default: true,
    doc:
      "render the subject-name + status-pill header at the top of the rail. Mobile-overlay callers pass false because the topbar already shows that context — duplicating it is noise."

  defp sidebar_inner(assigns) do
    ~H"""
    <div :if={@show_header} class="px-6 pt-8 pb-6">
      <.link
        navigate={@back_path}
        title={@back_title}
        class="display text-2xl tracking-tight leading-tight break-words block opacity-90 hover:opacity-100 transition-opacity"
      >
        {@subject.name}
      </.link>
      <.status_pill status={@status} class="mt-0.5" />
    </div>

    <nav class="px-2 flex-1 min-h-0 flex flex-col gap-7 overflow-y-auto text-sm pb-4">
      <.nav_entry :for={entry <- @nav} entry={entry} section={@section} />
    </nav>

    <.link
      navigate={~p"/workspace/account"}
      title="Account settings"
      class="block px-6 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] border-t border-base-content/10 hover:bg-base-content/5 transition-colors"
    >
      <p class="text-sm leading-tight truncate text-base-content/80">
        {@user.name || @user.email}
      </p>
      <p :if={@user.name} class="text-sm text-base-content/50 truncate mt-0.5">
        {@user.email}
      </p>
    </.link>
    """
  end

  attr :navigate, :string, required: true
  attr :active?, :boolean, required: true
  attr :variant, :atom, default: :default, values: [:default, :muted]
  slot :inner_block, required: true

  defp nav_link(assigns) do
    ~H"""
    <.link
      navigate={@navigate}
      class={[
        "px-4 py-2 rounded-md transition-colors leading-snug",
        cond do
          @active? -> "bg-base-content/10 text-base-content"
          @variant == :muted -> "text-base-content/50 hover:text-base-content hover:bg-base-content/5"
          true -> "text-base-content/75 hover:text-base-content hover:bg-base-content/5"
        end
      ]}
    >
      {render_slot(@inner_block)}
    </.link>
    """
  end

  # Discriminator: presence of `:items` means group, otherwise bare
  # item. Groups render a small uppercase label above their items —
  # tight rhythm (no gap between label and first item, tiny gap
  # between items, generous gap between groups via the nav-level
  # `gap-7`).
  attr :entry, :map, required: true
  attr :section, :any, required: true

  defp nav_entry(%{entry: %{items: _}} = assigns) do
    ~H"""
    <div>
      <p
        :if={@entry[:label]}
        class="px-4 mb-2 text-sm uppercase tracking-[0.18em] text-base-content/40 font-medium"
      >
        {@entry.label}
      </p>
      <div class="flex flex-col">
        <.nav_link
          :for={item <- @entry.items}
          navigate={item.navigate}
          active?={@section == item.section}
          variant={item[:variant] || :default}
        >
          {item.label}
        </.nav_link>
      </div>
    </div>
    """
  end

  defp nav_entry(assigns) do
    ~H"""
    <.nav_link navigate={@entry.navigate} active?={@section == @entry.section}>
      {@entry.label}
    </.nav_link>
    """
  end
end
