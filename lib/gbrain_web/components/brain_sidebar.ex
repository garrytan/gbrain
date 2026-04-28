defmodule GBrainWeb.Workspace.BrainSidebar.Components do
  @moduledoc """
  The brain-scoped left rail shared by every page under
  `/workspace/brains/:id/*` (chat, skills, …). One component so the
  shell stays identical across pages — only the active nav link
  changes.

  Status-pill labels and dot colors live here too: every page that
  shows a brain pill should agree on what "Running" looks like, what
  "Degraded" looks like, and so on.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  attr :user, :map, required: true
  attr :brain, :map, required: true
  attr :status, :atom, required: true
  attr :section, :atom, required: true, doc: "current page — :chat | :skills"

  def sidebar(assigns) do
    ~H"""
    <aside class="w-60 shrink-0 border-r border-base-content/10 flex flex-col">
      <div class="px-6 py-6">
        <.link
          navigate={~p"/workspace"}
          class="display text-2xl tracking-tight opacity-80 hover:opacity-100 transition-opacity"
        >
          gbrain
        </.link>
      </div>

      <div class="px-6">
        <p class="display text-lg leading-tight break-words">{@brain.name}</p>
        <div class="mt-2 flex items-center gap-2">
          <span class={"inline-block w-1.5 h-1.5 rounded-full " <> status_dot_class(@status)}></span>
          <span class="text-[11px] opacity-60">{status_label(@status)}</span>
        </div>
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
      </nav>

      <div class="px-6 py-5">
        <.link
          navigate={~p"/workspace/account"}
          class="block text-sm opacity-70 hover:opacity-100 transition-opacity"
        >
          {@user.name || @user.email}
        </.link>
      </div>
    </aside>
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

  @doc "Human-friendly label for a brain status atom."
  def status_label(:no_machine), do: "Not yet provisioned"
  def status_label(:pending), do: "Queued"
  def status_label(:provisioning), do: "Provisioning"
  def status_label(:running), do: "Running"
  def status_label(:degraded), do: "Degraded"
  def status_label(:unreachable), do: "Unreachable"
  def status_label(:stopped), do: "Stopped"
  def status_label(:destroyed), do: "Destroyed"

  @doc "Tailwind classes for the status dot for a brain status atom."
  def status_dot_class(:running), do: "bg-success animate-none"
  def status_dot_class(:provisioning), do: "bg-warning animate-pulse"
  def status_dot_class(:pending), do: "bg-base-content/40 animate-pulse"
  def status_dot_class(:degraded), do: "bg-warning animate-none"
  def status_dot_class(:unreachable), do: "bg-error animate-pulse"
  def status_dot_class(:stopped), do: "bg-base-content/40"
  def status_dot_class(:destroyed), do: "bg-error"
  def status_dot_class(:no_machine), do: "bg-base-content/30"
end
