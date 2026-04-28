defmodule GBrainWeb.Workspace.BrainSidebar.Components do
  @moduledoc """
  The brain-scoped left rail shared by every page under
  `/workspace/brains/:id/*` (chat, skills, …). One component so the
  shell stays identical across pages — only the active nav link
  changes.

  The status pill is rendered via `GBrainWeb.BrainComponents` —
  every page that shows a brain status routes through that module so
  pages can't drift on what "Running" or "Unreachable" looks like.
  """

  use Phoenix.Component
  use GBrainWeb, :verified_routes

  import GBrainWeb.BrainComponents, only: [status_pill: 1]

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
        <.status_pill status={@status} class="mt-2 text-[11px]" />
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
end
