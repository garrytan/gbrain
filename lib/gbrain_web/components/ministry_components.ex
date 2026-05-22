defmodule GBrainWeb.MinistryComponents do
  @moduledoc """
  Shared building blocks for the `/ministry/*` operator surface.

  The chrome (sidebar / page header / footer / subnav / ticker strip)
  lives in `GBrainWeb.MinistryChrome`. This module is the layer below
  that — the bits each page repeats inside its own content area:
  section headers, data tables, empty states, status badges, currency
  cells.

  The visual language is the editorial-cockpit aesthetic shared with
  the workspace: Fraunces `display` for titles, mono everywhere else,
  hairlines instead of cards, `text-base-content/55` for muted text,
  `uppercase tracking-[0.18em]` for labels. Tap targets are ≥44px
  per `docs/ui.md`.

  Every component takes a small, named set of attrs — no kitchen-sink
  prop bags. If a page needs something one-off, it stays inline.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  # ── Section header ──────────────────────────────────────────────
  #
  # An in-page subsection title with an optional inline hint. Used
  # everywhere inside a `.chrome` slot to introduce a region. The
  # `:hint` text is the muted "what this counts / what platform means"
  # context that pages tend to want next to the title.

  @doc """
  Renders a section title (Fraunces display, tracking-tight) plus an
  optional inline muted hint. Pair with `aria-labelledby` on the
  enclosing `<section>` for screen readers.

      <section aria-labelledby="totals">
        <.section_header id="totals" title="totals" hint="platform = ours · customer = theirs" />
        ...
      </section>
  """
  attr :id, :string, default: nil
  attr :title, :string, required: true
  attr :hint, :string, default: nil
  attr :size, :atom, values: [:md, :lg], default: :md

  def section_header(assigns) do
    ~H"""
    <div class="flex items-baseline gap-3 mb-4 flex-wrap">
      <h2
        id={@id}
        class={[
          "display tracking-tight",
          @size == :lg && "text-2xl",
          @size == :md && "text-xl"
        ]}
      >
        {@title}
      </h2>
      <span :if={@hint} class="text-sm text-base-content/55">{@hint}</span>
    </div>
    """
  end

  # ── Data table ──────────────────────────────────────────────────
  #
  # A scroll-wrapped table with the canonical cockpit styling:
  # `border-separate border-spacing-y-1` rows, uppercase tracking-caps
  # column headers at `/55` opacity, `hover:bg-base-content/5` on body
  # rows. The wrapper bleeds to the screen edge on phones so the scroll
  # affordance is visible without padding eating the rightmost column.
  #
  # Callers pass column headers via the `:head` slot and rows via the
  # `:body` slot. Empty state is rendered separately by the caller via
  # `<.empty>` — keeping it out of the table component avoids forcing
  # an "is empty?" flag into the API.

  @doc """
  Scroll-wrapped table with consistent cockpit styling. Wrap each
  `<th>` and `<tr>` directly in the provided slots; the component
  supplies the surrounding `<table>` + `<thead>` + `<tbody>` and the
  scroll wrapper.

      <.data_table min_width="48rem">
        <:head>
          <th class="text-left font-normal py-2">name</th>
          <th class="text-right font-normal py-2 px-3">calls</th>
        </:head>
        <:body>
          <tr :for={r <- @rows} class="hover:bg-base-content/5">
            <td class="py-2">{r.name}</td>
            <td class="py-2 px-3 text-right tabular-nums">{r.calls}</td>
          </tr>
        </:body>
      </.data_table>
  """
  attr :min_width, :string, default: nil, doc: "min-width of the inner table (e.g. \"48rem\")"
  attr :class, :string, default: nil

  slot :head, required: true
  slot :body, required: true

  def data_table(assigns) do
    ~H"""
    <div class={["overflow-x-auto -mx-4 sm:mx-0 px-4 sm:px-0", @class]}>
      <table class={[
        "w-full text-sm border-separate border-spacing-y-1",
        @min_width && "min-w-[#{@min_width}]"
      ]}>
        <thead class="text-sm uppercase tracking-[0.18em] text-base-content/55">
          <tr>{render_slot(@head)}</tr>
        </thead>
        <tbody>{render_slot(@body)}</tbody>
      </table>
    </div>
    """
  end

  # ── Empty state ─────────────────────────────────────────────────

  @doc """
  Muted "no data" message. Use inside `<section>`s where a list is
  empty. Optionally renders a follow-up link (e.g. "+ create one").

      <.empty msg="No invites yet." />
      <.empty msg="No invites yet." link_label="+ mint one" link_to={~p"/ministry/gratis/new"} />
  """
  attr :msg, :string, required: true
  attr :link_label, :string, default: nil
  attr :link_to, :string, default: nil

  def empty(assigns) do
    ~H"""
    <p class="text-sm text-base-content/55">
      {@msg}<.link
        :if={@link_label && @link_to}
        navigate={@link_to}
        class="ml-2 underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/60 text-base-content/65 hover:text-base-content transition-colors"
      ><span class="uppercase tracking-[0.18em]">{@link_label}</span></.link>
    </p>
    """
  end

  # ── Status badge ────────────────────────────────────────────────
  #
  # Inline pill for a categorical state — `:success` for "this is the
  # one we want", `:warning` for "this costs us money", `:muted` for
  # the neutral default, `:error` for paged-on failures. Color is
  # paired with a small dot so the meaning lands without relying on
  # hue alone (accessibility floor).

  @doc """
  Renders a small uppercase pill with a color dot. Use for billing
  buckets, lifecycle states, and other low-cardinality categorical
  values inside table cells.

      <.badge tone={:success} label="customer" />
      <.badge tone={:warning} label="platform" />
      <.badge tone={:muted} label="—" />
  """
  attr :tone, :atom, values: [:success, :warning, :error, :muted, :info], default: :muted
  attr :label, :string, required: true

  def badge(assigns) do
    ~H"""
    <span class={[
      "inline-flex items-center gap-1.5 text-sm uppercase tracking-[0.18em]",
      tone_class(@tone)
    ]}>
      <span class="inline-block w-1.5 h-1.5 rounded-full bg-current" aria-hidden="true"></span>
      {@label}
    </span>
    """
  end

  defp tone_class(:success), do: "text-success"
  defp tone_class(:warning), do: "text-warning"
  defp tone_class(:error), do: "text-error"
  defp tone_class(:info), do: "text-info"
  defp tone_class(:muted), do: "text-base-content/55"

  # ── Currency cell ───────────────────────────────────────────────
  #
  # `<td>` rendering a dollar amount with the cockpit's tabular
  # numerals and conditional opacity ramps. Pass `:accent_when_nonzero`
  # to make a nonzero value land as warning (used for platform-paid
  # buckets: $0 is fine, anything > $0 is money out of our pocket).

  @doc """
  Right-aligned `<td>` rendering a cents amount as dollars with
  tabular numerals. `:accent_when_nonzero` (`:warning` or `:none`)
  controls whether nonzero values pick up a warning color.

      <.currency_cell amount={row.platform_cents} accent_when_nonzero={:warning} />
      <.currency_cell amount={row.customer_cents} />
  """
  attr :amount, :integer, required: true
  attr :accent_when_nonzero, :atom, values: [:warning, :none], default: :none
  attr :class, :string, default: nil

  def currency_cell(assigns) do
    ~H"""
    <td class={[
      "py-2 px-3 text-right tabular-nums",
      currency_color(@amount, @accent_when_nonzero),
      @class
    ]}>
      ${cents_to_dollars(@amount)}
    </td>
    """
  end

  defp currency_color(0, _), do: "text-base-content/30"
  defp currency_color(_, :warning), do: "text-warning"
  defp currency_color(_, :none), do: "text-base-content/80"

  defp cents_to_dollars(cents) when is_integer(cents) do
    :erlang.float_to_binary(cents / 100, decimals: 2)
  end

  # ── Page wrapper ────────────────────────────────────────────────

  @doc """
  Standard outer wrapper for a ministry page's content area. Bakes
  in the responsive padding (`px-4 sm:px-8`) + vertical rhythm
  (`py-6 sm:py-8 space-y-10`). Pages that need a different rhythm
  pass `class` to override.

      <.page_body>
        <section>...</section>
        <section>...</section>
      </.page_body>
  """
  attr :class, :string, default: nil
  slot :inner_block, required: true

  def page_body(assigns) do
    ~H"""
    <div class={[
      "px-4 sm:px-8 py-6 sm:py-8 space-y-8 sm:space-y-10",
      @class
    ]}>
      {render_slot(@inner_block)}
    </div>
    """
  end
end
