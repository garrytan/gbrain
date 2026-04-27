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
  The standard header for any /app page. Logo links back to the
  marketing landing; user name links to /app/account; sign-out is a
  delete to /session.
  """
  attr :current_user, :map, required: true

  def header(assigns) do
    ~H"""
    <header class="max-w-3xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
      <.link
        navigate={~p"/"}
        class="display text-2xl tracking-tight opacity-70 hover:opacity-100"
      >
        gbrain
      </.link>
      <div class="flex items-center gap-5 text-sm">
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
    </header>
    """
  end
end
