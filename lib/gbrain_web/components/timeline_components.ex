defmodule GBrainWeb.Workspace.TimelineComponents do
  @moduledoc """
  Renderers for `GBrain.Timeline.Event` rows. Dispatches on
  `event_type` to one component per body type. Function components
  for static bodies (text message, credit alert, agent lifecycle);
  `GBrainWeb.Workspace.TimelineApprovalLive` for the interactive
  approve/deny pattern.

  Visual style stays close to the existing chat surface so the
  cutover from `openclaw_messages` doesn't change how a chat reads.
  """

  use GBrainWeb, :html

  alias GBrain.Timeline.Event

  attr :event, :map, required: true
  attr :harness, :map, required: true

  def timeline_event(%{event: %Event{event_type: :text_message, actor_kind: :system}} = assigns) do
    system_text_message(assigns)
  end

  def timeline_event(%{event: %Event{event_type: :text_message}} = assigns) do
    text_message(assigns)
  end

  def timeline_event(%{event: %Event{event_type: :credit_alert}} = assigns) do
    credit_alert(assigns)
  end

  def timeline_event(%{event: %Event{event_type: :agent_lifecycle}} = assigns) do
    agent_lifecycle(assigns)
  end

  def timeline_event(%{event: %Event{event_type: :approval}} = assigns) do
    ~H"""
    <.live_component
      module={GBrainWeb.Workspace.TimelineApprovalLive}
      id={"approval-#{@event.id}"}
      event={@event}
      harness={@harness}
    />
    """
  end

  def timeline_event(%{event: %Event{event_type: :change_set}} = assigns) do
    ~H"""
    <.live_component
      module={GBrainWeb.Workspace.TimelineChangeSetLive}
      id={"change-set-#{@event.id}"}
      event={@event}
      harness={@harness}
    />
    """
  end

  # ── Text message ────────────────────────────────────────────────

  attr :event, :map, required: true
  attr :harness, :map, required: true

  defp text_message(assigns) do
    assigns = assign(assigns, :author, actor_name(assigns.event, assigns.harness))

    ~H"""
    <li class="flex gap-3" id={"event-#{@event.id}"}>
      <.avatar actor_kind={@event.actor_kind} initial={String.first(@author)} />
      <div class="flex-1 min-w-0">
        <p class="text-xs text-base-content/60">
          <span class="font-medium">{@author}</span>
          <span class="ml-2 opacity-50">{format_time(@event.occurred_at)}</span>
          <span :if={is_nil(@event.body.completed_at)} class="ml-2 italic opacity-50">
            streaming…
          </span>
        </p>
        <%= if @event.actor_kind == :agent do %>
          <div class="chat-prose mt-1 break-words">
            {GBrainWeb.Workspace.SafeMarkdown.render(@event.body.content)}
          </div>
        <% else %>
          <p class="mt-1 whitespace-pre-wrap break-words">{@event.body.content}</p>
        <% end %>
      </div>
    </li>
    """
  end

  # ── System-actor text message (Slack-style inline note) ───────

  defp system_text_message(assigns) do
    ~H"""
    <li
      class="flex items-center gap-3 text-xs text-base-content/55"
      id={"event-#{@event.id}"}
    >
      <span class="flex-1 h-px bg-base-content/10"></span>
      <span class="px-2 italic max-w-[80%] text-center break-words">
        {@event.body.content}
        <span class="ml-2 opacity-60 not-italic">{format_time(@event.occurred_at)}</span>
      </span>
      <span class="flex-1 h-px bg-base-content/10"></span>
    </li>
    """
  end

  # ── Credit alert ────────────────────────────────────────────────

  defp credit_alert(assigns) do
    ~H"""
    <li
      class="flex items-center gap-3 text-xs text-base-content/55"
      id={"event-#{@event.id}"}
    >
      <span class="flex-1 h-px bg-base-content/10"></span>
      <span class="px-2 italic max-w-[80%] text-center break-words">
        <%= case {@event.body.level, @event.body.state} do %>
          <% {_, :resolved} -> %>
            Credit topped up.
            <span class="ml-1 opacity-60 not-italic">
              {format_time(@event.body.resolved_at)}
            </span>
          <% {:exhausted, :open} -> %>
            Credit exhausted.
            <.link
              navigate={~p"/workspace/harnesses/#{@harness.id}/settings"}
              class="ml-1 underline underline-offset-4 not-italic hover:text-primary"
            >
              Add credit →
            </.link>
          <% {:nudge, :open} -> %>
            Running low on credit.
            <.link
              navigate={~p"/workspace/harnesses/#{@harness.id}/settings"}
              class="ml-1 underline underline-offset-4 not-italic hover:text-primary"
            >
              View bill →
            </.link>
        <% end %>
      </span>
      <span class="flex-1 h-px bg-base-content/10"></span>
    </li>
    """
  end

  # ── Agent lifecycle ────────────────────────────────────────────

  defp agent_lifecycle(assigns) do
    ~H"""
    <li
      class="flex items-center gap-3 text-xs text-base-content/50"
      id={"event-#{@event.id}"}
    >
      <span class="flex-1 h-px bg-base-content/10"></span>
      <span class="px-2 italic max-w-[70%] text-center break-words">
        {lifecycle_text(@event.body, @harness)}
        <span class="ml-2 opacity-60 not-italic">{format_time(@event.occurred_at)}</span>
      </span>
      <span class="flex-1 h-px bg-base-content/10"></span>
    </li>
    """
  end

  defp lifecycle_text(%{kind: :provisioned}, harness), do: "#{harness.name} is set up."
  defp lifecycle_text(%{kind: :restarted}, harness), do: "#{harness.name} restarted."
  defp lifecycle_text(%{kind: :online}, harness), do: "#{harness.name} is back online."
  defp lifecycle_text(%{kind: :offline}, harness), do: "#{harness.name} went offline."

  defp lifecycle_text(%{kind: :upgraded, to_version: v}, harness) when is_binary(v) and v != "",
    do: "#{harness.name} upgraded to #{v}."

  defp lifecycle_text(%{kind: :upgraded}, harness), do: "#{harness.name} was upgraded."

  # ── Shared helpers ──────────────────────────────────────────────

  attr :actor_kind, :atom, required: true
  attr :initial, :string, required: true

  defp avatar(assigns) do
    ~H"""
    <div class={
      "shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-xs " <>
        if @actor_kind == :agent,
          do: "bg-primary/15 text-primary",
          else: "bg-base-200 text-base-content/70"
    }>
      {@initial}
    </div>
    """
  end

  defp format_time(%DateTime{} = dt),
    do: dt |> DateTime.to_time() |> Time.truncate(:second) |> Time.to_iso8601()

  defp format_time(_), do: ""

  defp actor_name(%Event{actor_kind: :agent}, harness), do: harness.name

  defp actor_name(
         %Event{actor_kind: :user, actor_user: %{name: name}},
         _harness
       )
       when is_binary(name) and name != "",
       do: name

  defp actor_name(%Event{actor_kind: :user, actor_user: %{email: email}}, _harness)
       when is_binary(email),
       do: email

  defp actor_name(_, _), do: "Someone"
end
