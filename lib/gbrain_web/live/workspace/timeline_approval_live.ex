defmodule GBrainWeb.Workspace.TimelineApprovalLive do
  @moduledoc """
  LiveComponent renderer for `:approval` events.

  Pending: shows Approve / Deny buttons. Clicking calls
  `GBrain.Agent.resolve_action/3` and flips the body's state via
  `GBrain.Timeline.Approval.resolve_changeset/3`. Re-renders as a
  one-line "Brad approved at 2:42 PM" history row.

  Lives as a LiveComponent (not a function component) because the
  resolve roundtrip mutates state and the renderer reflects it
  in place.
  """

  use GBrainWeb, :live_component

  alias GBrain.Agent
  alias GBrain.HarnessControl.Approvals

  @impl true
  def render(assigns) do
    ~H"""
    <li class="flex items-start gap-3" id={"event-#{@event.id}"}>
      <span class="flex-1 h-px mt-3 bg-base-content/10"></span>

      <div class="max-w-[80%] text-center px-2 text-xs text-base-content/65">
        <p class="italic break-words">{@event.body.prompt}</p>

        <%= case @event.body.state do %>
          <% :pending -> %>
            <div class="mt-2 inline-flex gap-2">
              <button
                type="button"
                phx-click="resolve"
                phx-value-choice="approve"
                phx-target={@myself}
                class="px-3 py-1 rounded-full bg-primary text-primary-content text-xs font-medium hover:bg-primary/90"
              >
                Approve
              </button>
              <button
                type="button"
                phx-click="resolve"
                phx-value-choice="deny"
                phx-target={@myself}
                class="px-3 py-1 rounded-full border border-base-content/20 text-xs hover:bg-base-200"
              >
                Deny
              </button>
            </div>
          <% :approved -> %>
            <p class="mt-1 not-italic opacity-80">
              {resolver_name(@event.body)} approved
              <span class="ml-1 opacity-60">{format_time(@event.body.resolved_at)}</span>
            </p>
          <% :denied -> %>
            <p class="mt-1 not-italic opacity-80">
              {resolver_name(@event.body)} denied
              <span class="ml-1 opacity-60">{format_time(@event.body.resolved_at)}</span>
            </p>
          <% :expired -> %>
            <p class="mt-1 not-italic opacity-60">
              Expired {format_time(@event.body.resolved_at)}
            </p>
        <% end %>
      </div>

      <span class="flex-1 h-px mt-3 bg-base-content/10"></span>
    </li>
    """
  end

  @impl true
  def handle_event("resolve", %{"choice" => choice_str}, socket) do
    choice = if choice_str == "approve", do: :approved, else: :denied

    %{event: event, harness: harness, current_user: user} = socket.assigns

    # Two-track resolve:
    #   1. HarnessControl.Approvals.resolve flips the DB row, audits,
    #      and broadcasts on the RequestAwait topic — wakes any plugin
    #      currently blocked in `request_and_wait/3` over the channel.
    #   2. Agent.resolve_action notifies the agent runtime for the
    #      voluntary `:turn_action_request` flow. No-op for plugin-
    #      initiated approvals (no matching pending tool call).
    with :ok <- Agent.resolve_action(harness, event.body.action_id, choice),
         {:ok, updated_body} <- Approvals.resolve(event.body, choice, actor: {:user, user}) do
      {:noreply, assign(socket, :event, %{event | body: updated_body})}
    else
      _ -> {:noreply, socket}
    end
  end

  # ── Helpers ─────────────────────────────────────────────────────

  defp resolver_name(%{resolved_by_user: %{name: name}}) when is_binary(name) and name != "",
    do: name

  defp resolver_name(%{resolved_by_user: %{email: email}}) when is_binary(email), do: email
  defp resolver_name(_), do: "Someone"

  defp format_time(%DateTime{} = dt),
    do: dt |> DateTime.to_time() |> Time.truncate(:second) |> Time.to_iso8601()

  defp format_time(_), do: ""
end
