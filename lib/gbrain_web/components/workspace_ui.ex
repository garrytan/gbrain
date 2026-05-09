defmodule GBrainWeb.Workspace.UI do
  @moduledoc """
  Shared function components for the `/workspace/*` LiveViews.

  These are the bits that we want to look identical across pages —
  page headers, primary buttons, the URL+Copy pair, the underlined
  tertiary link, the divided-list wrapper, and the mode-radio that
  the invitation-link wizard + edit pages share.

  When the same kind of element shows up on a new page later, reach
  for this module first instead of copy-pasting the Tailwind soup.

  ## Where the line is

  These are **workspace-flavored** primitives — they bake in the
  bespoke `bg-base-content` / `bg-base-200/60` palette + display-font
  type ramp the workspace section uses. They are not the same as
  `GBrainWeb.CoreComponents`, which still holds DaisyUI-generated
  primitives (flash, generic input, modal). Marketing pages and
  admin pages stay outside this module.
  """

  use Phoenix.Component

  @doc """
  Page header: small-caps eyebrow over a display h1, with an
  optional subtitle paragraph slot beneath.

  The eyebrow can be plain text or, when `:eyebrow_navigate` is
  set, a clickable breadcrumb back to the parent resource. Title
  is required.

  ## Examples

      <.page_header eyebrow="Profile" title={display_name(@user)}>
        <:subtitle>Edit your name and how you sign in.</:subtitle>
      </.page_header>

      <.page_header
        eyebrow={"\#{@org.name} · Team"}
        eyebrow_navigate={~p"/workspace/orgs/\#{@org.id}/members"}
        title="New invitation link"
      />
  """
  attr :eyebrow, :string, default: nil
  attr :eyebrow_navigate, :any, default: nil
  attr :title, :string, required: true
  slot :subtitle

  def page_header(assigns) do
    ~H"""
    <header>
      <p :if={@eyebrow} class="text-xs tracking-[0.2em] uppercase opacity-60">
        <.link
          :if={@eyebrow_navigate}
          navigate={@eyebrow_navigate}
          class="hover:text-base-content/80"
        >
          {@eyebrow}
        </.link>
        <span :if={!@eyebrow_navigate}>{@eyebrow}</span>
      </p>
      <h1 class="display text-4xl tracking-tight mt-1">{@title}</h1>
      <p :for={s <- @subtitle} class="mt-3 text-base-content/65 max-w-prose">
        {render_slot(s)}
      </p>
    </header>
    """
  end

  @doc """
  Workspace primary button. Dark fill, 44px tap target, the same
  type ramp as headings.

  Pass `phx-click` / `disabled` / `name` / `value` etc. via the
  global pass-through; type defaults to `"submit"` since most
  call-sites are form save buttons.

      <.primary_button>Save</.primary_button>
      <.primary_button type="button" phx-click="confirm">Confirm</.primary_button>
  """
  attr :type, :string, default: "submit"
  attr :class, :any, default: nil

  attr :rest, :global,
    include: ~w(disabled form name value phx-click phx-disable-with phx-value-id)

  slot :inner_block, required: true

  def primary_button(assigns) do
    ~H"""
    <button
      type={@type}
      class={[
        "inline-flex items-center justify-center min-h-[44px] px-5 rounded",
        "bg-base-content text-base-100 hover:bg-base-content/90",
        "text-sm font-medium tracking-tight transition-colors",
        "disabled:opacity-50 disabled:cursor-not-allowed",
        @class
      ]}
      {@rest}
    >
      {render_slot(@inner_block)}
    </button>
    """
  end

  @doc """
  Tertiary text link — the underline-offset-4 hover-decoration
  affordance used for "+ New X", "Edit", "Sign out", and similar
  secondary actions.

  Pass exactly one of `:navigate`, `:patch`, or `:href`. `:method`
  works for href-style links (e.g. delete /session).

      <.tertiary_link navigate={~p"/.../new"}>+ New invitation link</.tertiary_link>
      <.tertiary_link href={~p"/session"} method="delete">Sign out</.tertiary_link>
  """
  attr :navigate, :any, default: nil
  attr :patch, :any, default: nil
  attr :href, :any, default: nil
  attr :method, :string, default: nil
  attr :class, :any, default: nil
  attr :rest, :global
  slot :inner_block, required: true

  def tertiary_link(assigns) do
    ~H"""
    <.link
      navigate={@navigate}
      patch={@patch}
      href={@href}
      method={@method}
      class={[
        "text-base-content/70 hover:text-base-content",
        "underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70",
        "transition-colors",
        @class
      ]}
      {@rest}
    >
      {render_slot(@inner_block)}
    </.link>
    """
  end

  @doc """
  Read-only URL field with a Copy-to-clipboard button. Encapsulates
  the inline JS that toggles the button label to "Copied" for 1.5s.

      <.copy_url value={link_url(@link)} />
  """
  attr :value, :string, required: true
  attr :class, :any, default: nil

  def copy_url(assigns) do
    ~H"""
    <div class={["flex items-stretch gap-2", @class]}>
      <input
        type="text"
        value={@value}
        readonly
        onfocus="this.select()"
        class="flex-1 px-3 py-1.5 rounded-md bg-base-200/60 border border-base-content/10 font-mono text-xs text-base-content/80"
      />
      <button
        type="button"
        onclick="const i=this.previousElementSibling;navigator.clipboard.writeText(i.value);const t=this;const o=t.textContent;t.textContent='Copied';setTimeout(()=>{t.textContent=o},1500)"
        class="text-sm text-base-content/70 hover:text-base-content border border-base-content/15 hover:border-base-content/40 rounded-md px-3 transition-colors"
      >
        Copy
      </button>
    </div>
    """
  end

  @doc """
  Vertical list with hairline top + bottom borders and dividers
  between rows. The standard look for member rows, identity rows,
  workspace rows, etc. Just wraps `<ul>`; the children are the
  rows themselves (typically `<li class="flex items-center ...">`).

      <.divided_list>
        <li :for={m <- @members} class="flex items-center gap-4 py-4">…</li>
      </.divided_list>
  """
  attr :class, :any, default: nil
  attr :rest, :global
  slot :inner_block, required: true

  def divided_list(assigns) do
    ~H"""
    <ul
      class={[
        "mt-4 divide-y divide-base-content/5 border-y border-base-content/5",
        @class
      ]}
      {@rest}
    >
      {render_slot(@inner_block)}
    </ul>
    """
  end

  @doc """
  Approval-mode radio block used by the invitation-link wizard +
  edit page. A bordered card whose border darkens when selected,
  faded when disabled, with a title and a slot for the consequence
  copy beneath.

      <.mode_radio value="manual" checked={@mode == :manual} title="Approve each request manually">
        <p class="mt-1 text-sm text-base-content/65">…</p>
      </.mode_radio>
  """
  attr :value, :string, required: true
  attr :checked, :boolean, required: true
  attr :title, :string, required: true
  attr :disabled, :boolean, default: false
  attr :name, :string, default: "invite[mode]"
  slot :inner_block, required: true

  def mode_radio(assigns) do
    ~H"""
    <label class={[
      "block rounded-lg border p-4 cursor-pointer transition-colors",
      @checked && "border-base-content/40 bg-base-200/40",
      not @checked && "border-base-content/15 hover:border-base-content/30",
      @disabled && "opacity-50 cursor-not-allowed"
    ]}>
      <div class="flex items-start gap-3">
        <input
          type="radio"
          name={@name}
          value={@value}
          checked={@checked}
          disabled={@disabled}
          class="mt-0.5 accent-base-content"
        />
        <div class="flex-1 min-w-0">
          <p class="font-medium tracking-tight">{@title}</p>
          {render_slot(@inner_block)}
        </div>
      </div>
    </label>
    """
  end

  @doc """
  Destructive-action panel — the red-bordered "Danger zone" section
  where irreversible actions like "Delete workspace" or "Delete
  brain" live. A heading, a paragraph of consequences in the inner
  block, and a single navigate-link to the confirmation page.

  All destructive flows route through the `/<resource>/confirmation`
  page pattern (see `docs/confirmation.md`), so this component only
  exposes a `:navigate` target — never a JS confirm or POST shortcut.

      <.danger_zone
        label="Delete workspace"
        navigate={~p"/workspace/orgs/\#{@org.id}/confirmation?intent=destroy"}
      >
        Deleting this workspace permanently destroys every brain in it…
      </.danger_zone>
  """
  attr :label, :string, required: true
  attr :navigate, :any, required: true
  slot :inner_block, required: true

  def danger_zone(assigns) do
    ~H"""
    <section
      class="mt-16 rounded-lg border border-error/25 bg-error/5 p-6 md:p-7"
      aria-labelledby="settings-danger"
    >
      <h2 id="settings-danger" class="display text-xl tracking-tight text-error">
        Danger zone
      </h2>
      <p class="text-sm text-base-content/80 mt-2 leading-relaxed max-w-prose">
        {render_slot(@inner_block)}
      </p>
      <.link
        navigate={@navigate}
        class="mt-5 inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-error/40 text-error hover:bg-error/10 text-sm font-medium tracking-tight transition-colors"
      >
        {@label}
      </.link>
    </section>
    """
  end

  @doc """
  Render a health status pill for a Memory or Harness. Single
  translation point between the internal `health.status` atom and
  user-facing label + color. See `docs/healthcheck.md` for the
  contract.

      <.health_pill status={:healthy} />
      <.health_pill status={@health.status} reason={@health.reason} />

  When `:reason` is set we show it in a small dimmer line below the
  pill — useful in operator views; opt-out by omitting the attr.
  """
  attr :status, :atom, required: true
  attr :reason, :string, default: nil
  attr :show_reason, :boolean, default: false
  attr :class, :any, default: nil

  def health_pill(assigns) do
    ~H"""
    <div class={["inline-flex flex-col items-start", @class]}>
      <span class={[
        "inline-flex items-center gap-2 px-2 h-7 rounded-full text-xs",
        pill_class(@status)
      ]}>
        <span class={["w-2 h-2 rounded-full", dot_class(@status)]} aria-hidden="true"></span>
        {pill_label(@status)}
      </span>
      <p :if={@show_reason && @reason} class="mt-1 text-xs opacity-60">{@reason}</p>
    </div>
    """
  end

  # User-facing labels (don't leak internal atom names to customers).
  defp pill_label(:healthy), do: "Running"
  defp pill_label(:starting), do: "Starting up"
  defp pill_label(:degraded), do: "Has problems"
  defp pill_label(:unreachable), do: "Offline"
  defp pill_label(:unknown), do: "Status unknown"
  defp pill_label(_), do: "Status unknown"

  defp pill_class(:healthy), do: "bg-success/15 text-success"
  defp pill_class(:starting), do: "bg-warning/15 text-warning"
  defp pill_class(:degraded), do: "bg-warning/20 text-warning"
  defp pill_class(:unreachable), do: "bg-error/15 text-error"
  defp pill_class(:unknown), do: "bg-base-content/10 text-base-content/60"
  defp pill_class(_), do: "bg-base-content/10 text-base-content/60"

  defp dot_class(:healthy), do: "bg-success"
  defp dot_class(:starting), do: "bg-warning animate-pulse"
  defp dot_class(:degraded), do: "bg-warning"
  defp dot_class(:unreachable), do: "bg-error"
  defp dot_class(_), do: "bg-base-content/40"
end
