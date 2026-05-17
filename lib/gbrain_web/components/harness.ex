defmodule GBrainWeb.HarnessComponents do
  @moduledoc """
  Single source of truth for any UI that renders a brain.

  Every page that shows a brain status — sidebar, home cards, chat
  panes, skills page — routes through this module. The rule:

    * Compute the brain's status with `GBrain.Harnesses.derive_status/1`.
    * Render the visual with `<.status_pill status={@status} />`.
    * Branch on `status_kind/1` rather than pattern-matching on the
      raw status atom — so the answer to "what page should this
      render?" lives in **one** place across the codebase.

  This exists because we've watched contradictory UIs ship: sidebar
  saying "Running" while the chat pane said "isn't ready yet";
  workspace home reading `machine.status` while individual brain
  pages used `derive_status`. When two pages disagree about a brain,
  someone is lying, and the user can't tell which.

  ## Status taxonomy

  `derive_status/1` returns an atom; `status_kind/1` classifies it
  into a UI-level category that decides what kind of pane to show:

    * `:ready` — chat works; show the conversation.
    * `:building` — machine is being provisioned, upgraded, or hasn't
      been created yet. Show "wait for it" messaging + setup log.
    * `:silent` — machine is up but the agent isn't reporting.
      Distinct from `:building` because the brain *exists* — show
      history + "agent isn't responding right now" messaging.
    * `:terminal` — destroyed or stopped. Show what to do next.

  When a new status atom lands in `derive_status`, add it to
  `status_kind/1` here — that's the single classification site every
  LiveView picks up automatically.
  """

  use Phoenix.Component

  @doc """
  Classifies a brain status atom into a UI rendering category.

  Total: every atom returned by `GBrain.Harnesses.derive_status/1` has a
  matching clause. Adding a new status atom without adding a clause
  here is a compile-time error in any LiveView that pattern-matches
  on the result.
  """
  @spec status_kind(atom()) :: :ready | :building | :silent | :terminal
  def status_kind(:running), do: :ready
  def status_kind(:no_machine), do: :building
  def status_kind(:pending), do: :building
  def status_kind(:provisioning), do: :building
  def status_kind(:booting), do: :building
  def status_kind(:upgrading), do: :building
  def status_kind(:destroying), do: :building
  def status_kind(:unreachable), do: :silent
  def status_kind(:degraded), do: :silent
  def status_kind(:stopped), do: :terminal
  def status_kind(:destroyed), do: :terminal

  @doc "Human-friendly label for a brain status atom."
  @spec status_label(atom()) :: String.t()
  def status_label(:no_machine), do: "Not yet provisioned"
  def status_label(:pending), do: "Queued"
  def status_label(:provisioning), do: "Provisioning"
  def status_label(:booting), do: "Booting"
  def status_label(:running), do: "Running"
  def status_label(:degraded), do: "Degraded"
  def status_label(:unreachable), do: "Unreachable"
  def status_label(:upgrading), do: "Upgrading"
  def status_label(:stopped), do: "Stopped"
  def status_label(:destroying), do: "Destroying"
  def status_label(:destroyed), do: "Destroyed"

  @doc """
  Tailwind classes for the *border + background* of an alert container
  rendering content about a brain in this status — the "something needs
  attention" panes (unreachable, degraded, terminal). Returned as one
  class string ready to drop into `class={...}`.

  Pages that render an alert MUST get the colors from here, not inline.
  Otherwise: sidebar pill says one thing in error red, alert pane says
  the same thing in warning yellow, and the user has to guess which
  axis to trust. That's the bug class `HarnessComponents` exists to
  prevent — same module, same answer.
  """
  @spec status_alert_class(atom()) :: String.t()
  def status_alert_class(:unreachable), do: "border-error/40 bg-error/5"
  def status_alert_class(:degraded), do: "border-warning/40 bg-warning/5"
  def status_alert_class(:stopped), do: "border-base-content/20 bg-base-content/5"
  def status_alert_class(:destroyed), do: "border-error/40 bg-error/5"
  # Lifecycle/building states render in the neutral "wait" pane that
  # never raises an alert, so a class isn't needed for them. If a page
  # decides to show a building alert in the future, add the clause here.

  @doc "Tailwind classes for the colored status dot."
  @spec status_dot_class(atom()) :: String.t()
  def status_dot_class(:running), do: "bg-success animate-none"
  def status_dot_class(:provisioning), do: "bg-warning animate-pulse"
  def status_dot_class(:booting), do: "bg-warning animate-pulse"
  def status_dot_class(:pending), do: "bg-base-content/40 animate-pulse"
  def status_dot_class(:degraded), do: "bg-warning animate-none"
  def status_dot_class(:unreachable), do: "bg-error animate-pulse"
  def status_dot_class(:upgrading), do: "bg-warning animate-pulse"
  def status_dot_class(:stopped), do: "bg-base-content/40"
  def status_dot_class(:destroying), do: "bg-warning animate-pulse"
  def status_dot_class(:destroyed), do: "bg-error"
  def status_dot_class(:no_machine), do: "bg-base-content/30"

  @doc """
  The dot + label visual used everywhere a brain status appears.

  Pass an already-derived `:status` atom — the LiveView that owns the
  brain is responsible for calling `Harnesses.derive_status/1` (or
  overriding from a presence diff).

  ## Examples

      <.status_pill status={@status} />
      <.status_pill status={@status} class="text-xs" />
  """
  attr :status, :atom, required: true
  attr :class, :string, default: ""

  def status_pill(assigns) do
    ~H"""
    <div class={"flex items-center gap-2 #{@class}"}>
      <span class={"inline-block w-1.5 h-1.5 rounded-full " <> status_dot_class(@status)}></span>
      <span class="opacity-70">{status_label(@status)}</span>
    </div>
    """
  end
end
