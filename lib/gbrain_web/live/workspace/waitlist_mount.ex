defmodule GBrainWeb.Workspace.WaitlistMount do
  @moduledoc """
  LiveView `on_mount` hook that re-runs the waitlist gate at the LV
  layer. Defense in depth — the HTTP plug
  (`GBrainWeb.Gates.Waitlist`) already redirects unapproved users on
  the dead-render, but a direct WS reconnect or a hypothetical
  HTTP-plug bypass would skip that.

  Only enforces when `gates: [:waitlist]` is active for the current
  target. When inactive (dev / post-launch prod), the hook is a
  no-op and every authenticated user passes through.

  Mount order matters: this hook expects `:current_user` already
  assigned, so it must come AFTER `LiveHelpers.assign_current_user`
  in the `live_session` declaration.
  """

  import Phoenix.LiveView, only: [push_navigate: 2]

  alias GBrain.Target
  alias GBrain.Waitlist
  alias GBrainWeb.Ministry.Auth

  def on_mount(:enforce_waitlist, _params, _session, socket) do
    cond do
      not Target.gate?(:waitlist) -> {:cont, socket}
      Auth.admin?(socket.assigns[:current_user]) -> {:cont, socket}
      Waitlist.approved?(socket.assigns[:current_user]) -> {:cont, socket}
      socket.assigns[:current_user] -> {:halt, push_navigate(socket, to: "/waitlist/status")}
      true -> {:halt, push_navigate(socket, to: "/")}
    end
  end
end
