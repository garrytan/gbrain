defmodule GBrainWeb.MinistryChrome do
  @moduledoc """
  Shared chrome for every page under `/ministry/*`. Persistent left
  sidebar with surface navigation, a thin top strip, and a footer.

  Two design DNAs blended on purpose:

    * **Cockpit** — `font-mono` + tabular figures everywhere, hairline
      rules instead of cards, signal-only color, a `STATUS: NOMINAL`
      pill, terminal-style `tracking-caps` labels. This is the
      operator's bridge view of the system.

    * **gbrain** — Fraunces (`class="display"`) on the brand mark and
      section titles, the warm "paper" base-100 background, the same
      hairline opacity ramps the workspace uses. The admin surface
      shares the product family, it doesn't pretend to be a different
      app.

  Usage from any `Admin.*Live` render:

      <.chrome
        section={:harnesses}
        page_title="harnesses"
        page_subtitle="every brain in the system"
      >
        ... your content ...
      </.chrome>

  The page_title/subtitle slots are optional — pass them when you
  want the chrome to render the header strip on your behalf, leave
  them off if the page paints its own.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  @sections [
    %{key: :overview, label: "overview", href: "/ministry"},
    %{key: :harnesses, label: "harnesses", href: "/ministry/harnesses"},
    %{key: :inference, label: "inference", href: "/ministry/inference"},
    %{key: :machines, label: "machines", href: "/ministry/machines"},
    %{key: :gratis, label: "gratis", href: "/ministry/gratis"},
    %{key: :waitlist, label: "waitlist", href: "/ministry/waitlist"},
    %{key: :system, label: "system", href: "/ministry/system"}
  ]

  @doc """
  The full admin chrome: sidebar + page header strip + footer +
  default slot for page content.
  """
  attr :section, :atom, required: true, doc: "current section key (matches a sidebar entry)"

  attr :page_title, :string,
    default: nil,
    doc: "if set, renders a header strip with this serif title above the slot"

  attr :page_subtitle, :string, default: nil

  slot :actions,
    doc: "optional right-aligned controls in the header strip (e.g. a refresh button)"

  slot :inner_block, required: true

  def chrome(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col md:flex-row bg-base-100 text-base-content font-mono [font-variant-numeric:tabular-nums]">
      <.sidebar section={@section} />

      <div class="flex-1 min-w-0 flex flex-col">
        <.page_header
          :if={@page_title}
          title={@page_title}
          subtitle={@page_subtitle}
          actions={@actions}
        />

        <main id="main-content" class="flex-1 min-w-0">
          {render_slot(@inner_block)}
        </main>

        <.footer />
      </div>
    </div>
    """
  end

  # ── Sidebar ──────────────────────────────────────────────────────

  attr :section, :atom, required: true

  defp sidebar(assigns) do
    ~H"""
    <aside
      class="hidden md:flex w-56 shrink-0 flex-col border-r border-base-content/15 bg-base-200/40"
      aria-label="Admin navigation"
    >
      <div class="px-5 pt-7 pb-5 border-b border-base-content/10">
        <p class="display text-3xl tracking-tight leading-none">the ministry</p>
        <p class="mt-2 text-sm text-base-content/55 tracking-[0.18em] uppercase">
          gbrain.io
        </p>
      </div>

      <nav class="px-2 py-5 flex-1 min-h-0 overflow-y-auto" aria-label="Surfaces">
        <ul class="flex flex-col gap-0.5">
          <li :for={item <- sections()}>
            <.nav_item item={item} active?={item.key == @section} />
          </li>
        </ul>
      </nav>

      <div class="px-5 py-4 border-t border-base-content/10 text-sm space-y-2">
        <div class="flex items-center gap-2" role="status" aria-label="System status">
          <span class="inline-block w-1.5 h-1.5 rounded-full bg-success" aria-hidden="true"></span>
          <span class="uppercase tracking-[0.18em]">
            <span class="text-base-content/55">status:</span> nominal
          </span>
        </div>
        <time
          datetime={DateTime.to_iso8601(now())}
          class="block text-base-content/55"
        >
          {Calendar.strftime(now(), "%Y-%m-%d %H:%M UTC")}
        </time>
      </div>
    </aside>

    <details
      class="md:hidden border-b border-base-content/15 bg-base-200/40"
      aria-label="Admin navigation"
    >
      <summary class="px-4 py-4 text-sm uppercase tracking-[0.18em] cursor-pointer list-none [&::-webkit-details-marker]:hidden flex items-center gap-2 min-h-[44px]">
        <span class="display-italic text-base normal-case tracking-normal text-base-content/65 mr-1">
          the ministry
        </span>
        <span class="text-base-content/30" aria-hidden="true">›</span>
        <span>{section_label(@section)}</span>
        <span class="ml-auto text-base-content/40 text-xs" aria-hidden="true">menu</span>
      </summary>
      <ul class="px-2 py-2 flex flex-col gap-0.5 border-t border-base-content/10">
        <li :for={item <- sections()}>
          <.nav_item item={item} active?={item.key == @section} />
        </li>
      </ul>
    </details>
    """
  end

  attr :item, :map, required: true
  attr :active?, :boolean, required: true

  defp nav_item(assigns) do
    ~H"""
    <.link
      navigate={@item.href}
      class={[
        "flex items-center gap-3 pl-3 pr-2 py-2.5 rounded text-sm transition-colors min-h-[44px]",
        "focus:outline-none focus-visible:ring-2 focus-visible:ring-base-content/30",
        if(@active?,
          do: "bg-base-content/10 text-base-content",
          else: "text-base-content/65 hover:text-base-content hover:bg-base-content/5"
        )
      ]}
      aria-current={if @active?, do: "page", else: nil}
    >
      <span
        class={[
          "w-1 h-4 rounded-full",
          if(@active?, do: "bg-base-content/70", else: "bg-transparent")
        ]}
        aria-hidden="true"
      >
      </span>
      <span class="uppercase tracking-[0.18em]">{@item.label}</span>
    </.link>
    """
  end

  # ── Page header strip ────────────────────────────────────────────

  attr :title, :string, required: true
  attr :subtitle, :string, default: nil
  attr :actions, :any, default: []

  defp page_header(assigns) do
    ~H"""
    <header class="px-4 sm:px-8 pt-6 sm:pt-8 pb-5 sm:pb-6 border-b border-base-content/10 flex items-end justify-between gap-4 sm:gap-6 flex-wrap">
      <div>
        <h1 class="display text-3xl tracking-tight leading-none">{@title}</h1>
        <p :if={@subtitle} class="mt-2 text-sm text-base-content/55">{@subtitle}</p>
      </div>
      <div :if={@actions != []} class="flex items-center gap-3">
        {render_slot(@actions)}
      </div>
    </header>
    """
  end

  # ── Footer ───────────────────────────────────────────────────────

  defp footer(assigns) do
    assigns = assign(assigns, :now, now())

    ~H"""
    <footer class="px-4 sm:px-8 py-4 border-t border-base-content/10">
      <div class="flex items-center gap-4 text-sm text-base-content/55 flex-wrap">
        <span class="uppercase tracking-[0.18em]">read-only snapshot</span>
        <span class="text-base-content/25" aria-hidden="true">│</span>
        <span class="display-italic text-base text-base-content/65">
          the bridge of the ship
        </span>
        <span class="ml-auto">
          <span class="text-base-content/40 uppercase tracking-[0.18em]">rendered </span>
          <time datetime={DateTime.to_iso8601(@now)}>
            {Calendar.strftime(@now, "%Y-%m-%dT%H:%M:%SZ")}
          </time>
        </span>
      </div>
    </footer>
    """
  end

  # ── Sub-nav ──────────────────────────────────────────────────────
  #
  # Generalized switcher strip for a ministry section that has
  # sibling sub-pages sharing a URL prefix. Each page renders this
  # near the top of its content so the operator can move laterally
  # without bouncing back to the sidebar.
  #
  # Originally extracted from the machines section (cockpit / inventory
  # / drift) — see `@machines_subnav` below for that section's items.
  # Other sections that grow a sub-tab pattern declare their own list
  # and pass it via `:items`.

  @machines_subnav [
    %{key: :cockpit, label: "cockpit", href: "/ministry/machines"},
    %{key: :inventory, label: "inventory", href: "/ministry/machines/inventory"},
    %{key: :drift, label: "drift", href: "/ministry/machines/drift"}
  ]

  @doc """
  Generalized switcher strip. Pass a section label, a list of
  `%{key, label, href}` items, and the currently-active key.

      <.subnav label="machines:" items={machines_subnav_items()} active={:inventory} />

  `:label` is the leading muted prefix (e.g. `machines:`). Drop it to
  render a label-less switcher.
  """
  attr :label, :string, default: nil
  attr :items, :list, required: true
  attr :active, :atom, required: true
  attr :aria_label, :string, default: "Sub-navigation"

  def subnav(assigns) do
    ~H"""
    <nav
      class="px-4 sm:px-8 pt-4 pb-3 border-b border-base-content/10 flex items-center gap-4 sm:gap-5 text-sm overflow-x-auto"
      aria-label={@aria_label}
    >
      <span :if={@label} class="uppercase tracking-[0.18em] text-base-content/45">{@label}</span>
      <.link
        :for={item <- @items}
        navigate={item.href}
        class={[
          "uppercase tracking-[0.18em] transition-colors min-h-[44px] flex items-center",
          "focus:outline-none focus-visible:ring-2 focus-visible:ring-base-content/30 rounded",
          if(item.key == @active,
            do: "text-base-content font-medium",
            else: "text-base-content/55 hover:text-base-content"
          )
        ]}
        aria-current={if(item.key == @active, do: "page", else: nil)}
      >
        {item.label}
      </.link>
    </nav>
    """
  end

  @doc """
  Convenience for the machines section — wraps `subnav/1` with the
  machines section's items so callers in `MachinesLive`, `InventoryLive`,
  `DriftLive` don't have to re-declare the list.

      <.machines_subnav active={:inventory} />
  """
  attr :active, :atom, required: true

  def machines_subnav(assigns) do
    assigns = assign(assigns, :items, @machines_subnav)

    ~H"""
    <.subnav label="machines:" items={@items} active={@active} aria_label="Machines sections" />
    """
  end

  # ── Ticker strip ────────────────────────────────────────────────
  #
  # A row of label/value stats with vertical-bar separators between
  # them. Used as a thin metadata bar near the top of a ministry
  # page (`overview` → users/orgs/MRR; `inventory` → brains/orgs/
  # distinct images). Pass `<.ticker_stat>` children as the inner
  # block; mark the final one with `last` so the trailing separator
  # is suppressed.

  attr :aria_label, :string, default: "Totals"
  slot :inner_block, required: true

  def ticker_strip(assigns) do
    ~H"""
    <div
      class="px-4 sm:px-8 py-4 border-b border-base-content/10 flex items-baseline gap-0 text-sm overflow-x-auto"
      aria-label={@aria_label}
    >
      {render_slot(@inner_block)}
    </div>
    """
  end

  attr :label, :string, required: true
  attr :value, :string, required: true
  attr :last, :boolean, default: false

  def ticker_stat(assigns) do
    ~H"""
    <span class="flex items-baseline gap-2 pr-4 whitespace-nowrap">
      <span class="text-sm uppercase tracking-[0.18em] text-base-content/55">{@label}</span>
      <span class="text-sm">{@value}</span>
      <span :if={not @last} class="text-base-content/20 pl-2" aria-hidden="true">│</span>
    </span>
    """
  end

  # ── Section metadata ─────────────────────────────────────────────

  @doc "Public list of admin sections, for callers that want to render their own nav."
  def sections, do: @sections

  defp section_label(key) do
    case Enum.find(@sections, &(&1.key == key)) do
      nil -> "overview"
      %{label: l} -> l
    end
  end

  defp now, do: DateTime.utc_now()
end
