defmodule GBrainWeb.Workspace.HarnessChatLive do
  @moduledoc """
  Brain chat — talk to a harness. The page IS the chat: full-height
  layout with a scrollable thread and a pinned composer.

  Live signal sources, in order of preference:

    1. **PubSub events** broadcast on the brain's topic — chat messages,
       status transitions, and provisioning step logs arrive in
       near-real-time.
    2. **2-second poll fallback** — re-reads the brain row so the page
       converges even when broadcasts miss (cluster boundaries, process
       crashes, etc.).

  Chat is **multi-player**: any org member viewing this brain sees
  every message in the same thread. User messages carry the sender's
  name; brain replies are attributed to the brain itself and rendered
  as markdown (the agent emits markdown for emphasis, lists, code).
  """

  use GBrainWeb, :live_view

  alias GBrain.{Harnesses, RateLimit}
  alias GBrain.Harnesses.{Harness, Lifecycle}
  alias GBrain.OpenClaw.Message, as: OpenClawMessage
  alias GBrainWeb.Workspace.HarnessAccess
  import GBrainWeb.Workspace.HarnessSidebar.Components
  import GBrainWeb.HarnessComponents, only: [status_kind: 1, status_alert_class: 1]

  # Per-user chat send budget. The agent run behind every "send" calls
  # Anthropic; an unbounded user can rack up arbitrary spend. The limit
  # is per *user*, not per brain — a user with three brains shouldn't
  # get 3× budget. Tuned for human pace: ~one message per 3 seconds.
  @chat_send_limit 20
  @chat_send_window_seconds 60

  @poll_ms 2_000
  @max_log_lines 500

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    user = socket.assigns[:current_user]

    case HarnessAccess.authorize(user, harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        if connected?(socket) do
          :ok = Harnesses.subscribe(harness)
          :ok = subscribe_agent_presence(harness)
          schedule_poll()
        end

        harness = Harnesses.with_runtime(harness)
        messages = Harnesses.list_messages(harness)

        {:ok,
         socket
         |> assign(:page_title, harness.name)
         |> assign(:user, user)
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:status, Harnesses.derive_status(harness))
         |> assign(:agent_present?, agent_present?(harness))
         |> assign(:provision_job, Harnesses.last_provision_job(harness))
         |> assign(:chat_form, to_form(%{"content" => ""}, as: :chat))
         |> assign(:messages, messages)
         |> assign(:awaiting_reply?, Harnesses.thinking?(harness))
         |> assign(:log, persisted_log(harness))
         |> assign(:compute_health, nil)
         |> assign(:compute_health_at, nil)
         |> maybe_refresh_compute_health()}
    end
  end

  # ── Event handlers ──────────────────────────────────────────────

  @impl true
  def handle_info(:poll, socket) do
    schedule_poll()

    case Harnesses.get(socket.assigns.harness.id) do
      nil ->
        {:noreply,
         socket
         |> put_flash(:error, "Brain was deleted.")
         |> redirect(to: ~p"/workspace")}

      harness ->
        harness = Harnesses.with_runtime(harness)

        {:noreply,
         socket
         |> assign(:harness, harness)
         |> assign(:status, Harnesses.derive_status(harness))
         |> assign(:provision_job, Harnesses.last_provision_job(harness))
         |> maybe_refresh_compute_health()}
    end
  end

  @impl true
  def handle_info({:health_change, derived}, socket) do
    # Phase 7.8: HealthMonitor broadcasts on harness_health:<id> when
    # the derived status flips. Composer is enabled iff status is
    # :healthy (the brain's gateway probed cleanly).
    harness = Harnesses.with_runtime(socket.assigns.harness)

    {:noreply,
     socket
     |> assign(:agent_present?, derived.status == :healthy)
     |> assign(:harness, harness)
     |> assign(:status, Harnesses.derive_status(harness))
     |> maybe_refresh_compute_health()}
  end

  @impl true
  def handle_info({:harness_event, :log, message}, socket) do
    {:noreply, append_log(socket, message)}
  end

  @impl true
  def handle_info({:harness_event, :status, _status}, socket) do
    # Lifecycle status changes refresh the brain row and re-derive
    # the user-facing pill from (machine.status, presence). We don't
    # blindly trust the broadcast value because it's only one of two
    # axes that go into derive_status/1.
    harness = Harnesses.with_runtime(socket.assigns.harness)

    {:noreply,
     socket
     |> assign(:harness, harness)
     |> assign(:status, Harnesses.derive_status(harness))
     |> maybe_refresh_compute_health()}
  end

  @impl true
  def handle_info({:harness_event, :pending, pending?}, socket) do
    {:noreply, assign(socket, :awaiting_reply?, pending?)}
  end

  @impl true
  def handle_info({:harness_event, :message, msg}, socket) do
    msg = ensure_user_loaded(msg)

    socket =
      socket
      |> update(:messages, fn msgs -> append_unique(msgs, msg) end)
      |> then(fn s ->
        if msg.role == :assistant, do: assign(s, :awaiting_reply?, false), else: s
      end)

    {:noreply, socket}
  end

  @impl true
  def handle_event("recheck_compute", _params, socket) do
    # Operator clicked "Re-check" in the silent pane. Bust the 30s
    # cache and probe again. Useful right after a fix lands so the UI
    # shows the new state without waiting on the cache window.
    socket =
      socket
      |> assign(:compute_health_at, nil)
      |> maybe_refresh_compute_health()

    {:noreply, socket}
  end

  @impl true
  def handle_event("send", %{"chat" => %{"content" => content}}, socket) do
    user = socket.assigns.user

    case RateLimit.check(:chat_send, user.id, @chat_send_limit, @chat_send_window_seconds) do
      {:error, {:rate_limited, retry_after}} ->
        {:noreply,
         put_flash(
           socket,
           :error,
           "You're sending messages too fast. Try again in #{retry_after}s."
         )}

      :ok ->
        case Harnesses.send_message(socket.assigns.harness, user, content) do
          {:ok, msg} ->
            {:noreply,
             socket
             |> update(:messages, fn msgs -> append_unique(msgs, msg) end)
             |> assign(:chat_form, to_form(%{"content" => ""}, as: :chat))
             |> assign(:awaiting_reply?, true)}

          {:error, :empty} ->
            {:noreply, socket}

          {:error, :no_machine} ->
            {:noreply, put_flash(socket, :error, "Agent isn't running yet.")}

          {:error, _changeset} ->
            {:noreply, put_flash(socket, :error, "Couldn't send.")}
        end
    end
  end

  # ── Helpers ─────────────────────────────────────────────────────

  defp schedule_poll, do: Process.send_after(self(), :poll, @poll_ms)

  defp append_log(socket, message) do
    timestamped = {DateTime.utc_now(), message}

    log =
      [timestamped | socket.assigns.log]
      |> Enum.take(@max_log_lines)

    assign(socket, :log, log)
  end

  # Cold-mount seed for the setup-details panel. Live PubSub events
  # only land while the LV is connected, so a refresh used to wipe the
  # panel — even though `Harnesses.log_persistent/2` already writes each
  # provision-flow milestone to the machine_transitions timeline. We
  # project those rows back into the same `{at, msg}` shape the
  # in-memory log uses, so refreshes come up populated and live events
  # continue to prepend over the seed.
  defp persisted_log(harness) do
    harness
    |> Lifecycle.timeline(limit: @max_log_lines)
    |> Enum.flat_map(fn t ->
      case t.reason do
        reason when is_binary(reason) and reason != "" ->
          [{t.occurred_at, reason}]

        _ ->
          []
      end
    end)
  end

  defp ensure_user_loaded(
         %OpenClawMessage{role: :user, user: %Ecto.Association.NotLoaded{}} = msg
       ),
       do: GBrain.Repo.preload(msg, :user)

  defp ensure_user_loaded(msg), do: msg

  defp append_unique(msgs, %OpenClawMessage{id: id} = msg) do
    if Enum.any?(msgs, &(&1.id == id)), do: msgs, else: msgs ++ [msg]
  end

  # Phase 7.8: subscribe to the new `harness_health:<id>` PubSub topic
  # written by `HealthMonitor`. Replaces the old Phoenix.Presence-based
  # `harnesses:<id>:agent` subscription. The topic carries
  # `{:health_change, derived}` messages on transitions; on cold mount
  # we read the current row from `harness_health` directly so the
  # composer state is correct from the first render.
  defp subscribe_agent_presence(%Harness{id: harness_id}) do
    Phoenix.PubSub.subscribe(GBrain.PubSub, "harness_health:#{harness_id}")
  end

  # Is the brain considered alive for chat purposes? Reads from
  # `harness_health.status` (the new system). Healthy = composer
  # enabled. Cold mount falls back to true when no health row exists
  # yet — the brain has just been provisioned and the first probe
  # hasn't landed; gating on no-row-yet would block fresh-provision
  # chats unnecessarily.
  defp agent_present?(%Harness{} = harness) do
    case Harnesses.current_machine(harness) do
      %{external_id: ext} = machine when is_binary(ext) ->
        case Harnesses.get_health(machine) do
          %{status: :healthy} -> true
          %{status: :starting} -> false
          %{status: _} -> false
          # No health row yet (first probe pending) — don't block
          # the composer; the monitor will write a row within ~30s
          # and we'll get the broadcast.
          nil -> true
        end

      _ ->
        false
    end
  end

  defp message_author(%OpenClawMessage{role: :assistant}, harness), do: harness.name

  defp message_author(%OpenClawMessage{user: %{name: name}}, _harness) when is_binary(name),
    do: name

  defp message_author(%OpenClawMessage{user: %{email: email}}, _harness), do: email
  defp message_author(_, _harness), do: "Someone"

  defp format_time(%DateTime{} = dt),
    do: dt |> DateTime.to_time() |> Time.truncate(:second) |> Time.to_iso8601()

  # The agent emits markdown — bold, lists, fenced code. Earmark with
  # `escape: true` (default) escapes inline HTML in the source so a
  # prompt-injected `<script>` becomes text, not a tag.
  defp render_markdown(content) when is_binary(content) do
    case Earmark.as_html(content, compact_output: true) do
      {:ok, html, _} -> Phoenix.HTML.raw(html)
      {:error, html, _} -> Phoenix.HTML.raw(html)
    end
  end

  # ── Worker-error display helpers ────────────────────────────────

  defp last_worker_error(nil), do: nil
  defp last_worker_error(%{errors: []}), do: nil
  defp last_worker_error(%{errors: nil}), do: nil

  defp last_worker_error(%{errors: errors}) when is_list(errors) do
    errors
    |> List.last()
    |> case do
      %{"error" => err} -> err
      _ -> nil
    end
  end

  defp worker_failed?(nil), do: false
  defp worker_failed?(%{state: state}) when state in ["discarded", "retryable"], do: true
  defp worker_failed?(_), do: false

  # Dev-only hints. In prod the Docker adapter never runs, so these
  # never match — the generic "couldn't bring this brain online" copy
  # in `provision_failed` is what customers see. We keep these in dev
  # because the engineer running `mix gbrain.server` is the user.
  defp diagnose(error_string) when is_binary(error_string) do
    if dev?() do
      cond do
        String.contains?(error_string, "docker.sock") and
            String.contains?(error_string, "no such file") ->
          "Docker daemon isn't reachable. If you use Colima, run `colima start`. " <>
            "If you use Docker Desktop, start it. Then click Try again."

        String.contains?(error_string, "Cannot connect to the Docker daemon") ->
          "Docker daemon isn't running. Start it and click Try again."

        String.contains?(error_string, "Unable to find image") or
            String.contains?(error_string, "manifest unknown") ->
          "Runtime image gbrain-runtime:dev isn't built. Run `mix gbrain.runtime.build` " <>
            "and click Try again."

        true ->
          nil
      end
    end
  end

  defp diagnose(_), do: nil

  @dev? Mix.env() == :dev
  defp dev?, do: @dev?

  # ── Compute-layer health (lazy, cached) ─────────────────────────

  # Cache compute_health for 30s while the brain is in a silent
  # status. The probe is cheap (one Fly API GET) but we don't want to
  # hammer it on every poll — silent brains poll the same as ready
  # ones (every 2s). When the brain is ready or building, drop the
  # cached value so we re-probe immediately if it flips silent.
  @compute_health_ttl_seconds 30
  defp maybe_refresh_compute_health(socket) do
    case status_kind(socket.assigns.status) do
      :silent ->
        now = DateTime.utc_now()
        last_at = socket.assigns[:compute_health_at]

        if compute_health_stale?(last_at, now) do
          health = Harnesses.compute_health(socket.assigns.harness, now)

          socket
          |> assign(:compute_health, health)
          |> assign(:compute_health_at, now)
        else
          socket
        end

      _ ->
        socket
        |> assign(:compute_health, nil)
        |> assign(:compute_health_at, nil)
    end
  end

  defp compute_health_stale?(nil, _now), do: true

  defp compute_health_stale?(%DateTime{} = last_at, now) do
    DateTime.diff(now, last_at, :second) >= @compute_health_ttl_seconds
  end

  # Pick the headline + body shown in the silent pane. Compute-layer
  # findings beat the generic presence-only copy, because they tell
  # the user something they can act on ("brain crashed at boot,
  # reprovision") instead of restating what they already see ("agent
  # isn't responding"). Falls back to status-only copy when the probe
  # hasn't run yet (cold mount inside the cache window) or returned
  # `:ok` (compute is fine; the agent specifically is silent).
  defp silent_pane_copy(_status, {:crash_looping, _details}) do
    %{
      headline: "Brain crashed at boot.",
      body:
        "Your brain's container failed to start. This is usually a runtime image problem; resetting the brain is the next step. If it keeps happening, get in touch.",
      show_recheck?: true
    }
  end

  defp silent_pane_copy(_status, {:stopped, _details}) do
    %{
      headline: "Harness is stopped.",
      body: "Your brain isn't running right now. Reprovision it to bring it back online.",
      show_recheck?: true
    }
  end

  defp silent_pane_copy(_status, {:missing, %{reason: :no_external_id}}) do
    %{
      headline: "Harness is still being provisioned.",
      body: "Hang tight — this usually takes under a minute.",
      show_recheck?: true
    }
  end

  defp silent_pane_copy(_status, {:missing, _details}) do
    %{
      headline: "Brain has no machine.",
      body:
        "We can't find a running container for this brain on the host platform. Reprovision to recreate it.",
      show_recheck?: true
    }
  end

  defp silent_pane_copy(_status, {:error, _reason}) do
    %{
      headline: "Couldn't read the brain's host.",
      body:
        "We couldn't reach the host platform to check on this brain. The brain itself may still be fine — try Re-check in a moment.",
      show_recheck?: true
    }
  end

  # No compute-health result yet, OR compute layer says :ok — fall
  # back to the presence-driven copy keyed off the status atom.
  defp silent_pane_copy(:degraded, _) do
    %{
      headline: "Agent is reporting trouble.",
      body:
        "Your brain is reachable but reporting trouble. History is below; new messages may not land cleanly until this clears.",
      show_recheck?: false
    }
  end

  defp silent_pane_copy(:unreachable, _) do
    %{
      headline: "Brain isn't responding right now.",
      body:
        "Your brain is online but hasn't reported in for a minute or two. It usually reconnects on its own — try refreshing in a moment.",
      show_recheck?: false
    }
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} harness={@harness} status={@status} section={:chat} />

      <main id="main-content" class="flex-1 min-w-0 relative flex flex-col">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:chat}
        />
        <div class="flex-1 min-h-0 relative">
          <%= case status_kind(@status) do %>
            <% :ready -> %>
              <.chat_pane
                harness={@harness}
                messages={@messages}
                awaiting_reply?={@awaiting_reply?}
                chat_form={@chat_form}
              />
            <% :silent -> %>
              <.agent_silent_pane
                status={@status}
                messages={@messages}
                log={@log}
                compute_health={@compute_health}
              />
            <% kind when kind in [:building, :terminal] -> %>
              <.not_ready_pane harness={@harness} provision_job={@provision_job} log={@log} />
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  # ── Function components ─────────────────────────────────────────
  # Page-private. The sidebar lives in
  # `GBrainWeb.Workspace.HarnessSidebar.Components` because it's shared
  # with the skills page.

  attr :harness, :map, required: true
  attr :messages, :list, required: true
  attr :awaiting_reply?, :boolean, required: true
  attr :chat_form, :map, required: true

  defp chat_pane(assigns) do
    ~H"""
    <div
      id="chat-thread"
      phx-hook="ChatScroll"
      class="absolute inset-0 overflow-y-auto px-6 pt-8"
    >
      <div class="max-w-3xl mx-auto">
        <ul :if={@messages != []} class="space-y-10">
          <.message :for={msg <- @messages} msg={msg} harness={@harness} />
        </ul>

        <div :if={@messages == []} class="text-center text-base-content/50 py-20">
          No messages yet. Say something to your brain.
        </div>

        <.thinking_bubble :if={@awaiting_reply?} harness={@harness} />

        <%!-- Spacer so the last message clears the floating composer when tailing. --%>
        <div class="h-32"></div>
      </div>
    </div>

    <.composer chat_form={@chat_form} />
    """
  end

  attr :msg, :map, required: true
  attr :harness, :map, required: true

  defp message(%{msg: %{role: :system}} = assigns), do: system_message(assigns)

  defp message(assigns) do
    ~H"""
    <li class="flex gap-3">
      <.avatar role={@msg.role} initial={String.first(message_author(@msg, @harness))} />
      <div class="flex-1 min-w-0">
        <p class="text-xs text-base-content/60">
          <span class="font-medium">{message_author(@msg, @harness)}</span>
          <span class="ml-2 opacity-50">{format_time(@msg.inserted_at)}</span>
        </p>
        <%= if @msg.role == :assistant do %>
          <div class="chat-prose mt-1 break-words">{render_markdown(@msg.content)}</div>
        <% else %>
          <p class="mt-1 whitespace-pre-wrap break-words">{@msg.content}</p>
        <% end %>
      </div>
    </li>
    """
  end

  # Slack-style inline system line: centered, subtle, with thin dividers
  # bracketing the text. Never an avatar — system messages aren't from
  # anyone in particular, they're metadata about the chat itself.
  attr :msg, :map, required: true
  attr :harness, :map, required: true

  defp system_message(assigns) do
    ~H"""
    <li class="flex items-center gap-3 text-xs text-base-content/50">
      <span class="flex-1 h-px bg-base-content/10"></span>
      <span class="px-2 italic max-w-[70%] text-center break-words">
        {@msg.content}
        <span class="ml-2 opacity-60 not-italic">{format_time(@msg.inserted_at)}</span>
      </span>
      <span class="flex-1 h-px bg-base-content/10"></span>
    </li>
    """
  end

  attr :role, :atom, required: true
  attr :initial, :string, required: true

  defp avatar(assigns) do
    ~H"""
    <div class={
      "shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-xs " <>
        if @role == :assistant, do: "bg-primary/15 text-primary",
        else: "bg-base-200 text-base-content/70"
    }>
      {@initial}
    </div>
    """
  end

  attr :harness, :map, required: true

  defp thinking_bubble(assigns) do
    ~H"""
    <div class="mt-10 flex gap-3" aria-live="polite">
      <.avatar role={:assistant} initial={String.first(@harness.name)} />
      <div class="flex-1 min-w-0">
        <p class="text-xs text-base-content/60">
          <span class="font-medium">{@harness.name}</span>
          <span class="ml-2 opacity-50">thinking…</span>
        </p>
        <div class="mt-1 inline-flex items-center gap-1.5 px-4 py-3 rounded-2xl bg-primary/10">
          <span
            class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
            style="animation-delay: 0ms"
          />
          <span
            class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
            style="animation-delay: 150ms"
          />
          <span
            class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
            style="animation-delay: 300ms"
          />
        </div>
      </div>
    </div>
    """
  end

  # Floating composer pill. Outer wrapper is pointer-events-none so messages
  # behind it stay clickable; the form re-enables pointer events for itself.
  # Translucent + backdrop-blur + soft gradient fade gives the "content slides
  # under" effect when scrolling. The textarea + ChatComposer JS hook owns
  # auto-grow, Enter-to-send, and the iOS-friendly clear-and-refocus.
  attr :chat_form, :map, required: true

  defp composer(assigns) do
    ~H"""
    <div class="absolute inset-x-0 bottom-0 px-6 pt-10 pb-5 pointer-events-none bg-gradient-to-t from-base-100 via-base-100/85 to-transparent">
      <.form
        for={@chat_form}
        phx-submit="send"
        phx-hook="ChatComposer"
        id="chat-composer"
        class="pointer-events-auto max-w-3xl mx-auto flex items-end gap-1 pl-2 pr-1.5 py-1.5 rounded-3xl border border-base-content/15 focus-within:border-base-content/50 transition-colors bg-base-100/95 backdrop-blur shadow-lg shadow-base-content/5"
      >
        <textarea
          name="chat[content]"
          rows="1"
          placeholder="Send a message…"
          autocomplete="off"
          autofocus
          class="flex-1 px-3 py-2 bg-transparent focus:outline-none text-base-content placeholder:text-base-content/40 resize-none leading-6 max-h-48"
        >{Phoenix.HTML.Form.input_value(@chat_form, :content)}</textarea>
        <button
          type="submit"
          class="shrink-0 px-5 py-2 rounded-full bg-primary text-primary-content text-sm font-medium hover:bg-primary/90 transition-colors"
        >
          Send
        </button>
      </.form>
    </div>
    """
  end

  attr :provision_job, :map, default: nil
  attr :harness, :map, required: true
  attr :log, :list, required: true

  defp not_ready_pane(assigns) do
    ~H"""
    <div class="absolute inset-0 overflow-y-auto px-6 py-12">
      <div class="max-w-3xl mx-auto">
        <.provision_failed
          :if={worker_failed?(@provision_job)}
          harness={@harness}
          job={@provision_job}
        />

        <div
          :if={not worker_failed?(@provision_job)}
          class="rounded-lg border border-base-content/10 p-8 text-center"
        >
          <p class="text-base-content/70">Your brain isn't ready yet.</p>
          <p class="mt-1 text-sm text-base-content/50">
            Chat opens up as soon as the brain is running.
          </p>
        </div>

        <.setup_log :if={@log != []} entries={@log} />
      </div>
    </div>
    """
  end

  attr :status, :atom, required: true
  attr :messages, :list, required: true
  attr :log, :list, required: true
  attr :compute_health, :any, default: nil

  # The brain has been provisioned — its container is up and the
  # gateway is healthy — but the agent presence channel hasn't reported
  # in within the freshness window (`:unreachable`) or is reporting a
  # degraded gateway (`:degraded`). Distinct from `not_ready_pane`,
  # which is for "the machine doesn't exist yet."
  #
  # When `compute_health` is set, we let the compute-layer probe drive
  # the headline + body — "Brain crashed at boot" beats "Unreachable"
  # whenever we can tell the two apart. The presence-only copy stays
  # as the fallback for the case where compute is healthy but the
  # agent specifically isn't checking in.
  defp agent_silent_pane(assigns) do
    assigns = assign(assigns, :pane, silent_pane_copy(assigns.status, assigns.compute_health))

    ~H"""
    <div class="absolute inset-0 overflow-y-auto px-6 py-12">
      <div class="max-w-3xl mx-auto space-y-6">
        <div class={["rounded-lg border p-6", status_alert_class(@status)]}>
          <p class="font-medium">{@pane.headline}</p>
          <p class="mt-1 text-sm text-base-content/70">{@pane.body}</p>
          <button
            :if={@pane.show_recheck?}
            phx-click="recheck_compute"
            class="mt-4 inline-block px-3 py-1.5 rounded-full bg-base-100 border border-base-content/20 text-xs font-medium hover:bg-base-200 transition-colors"
          >
            Re-check
          </button>
        </div>

        <div :if={@messages != []} class="space-y-3">
          <p class="text-xs uppercase tracking-wide text-base-content/40">History</p>
          <div class="rounded-lg border border-base-content/10 p-4 space-y-3 max-h-96 overflow-y-auto">
            <div :for={msg <- @messages} class="text-sm">
              <span class="font-medium">{msg.role}:</span>
              <span class="text-base-content/80">{msg.content}</span>
            </div>
          </div>
        </div>

        <.setup_log :if={@log != []} entries={@log} />
      </div>
    </div>
    """
  end

  attr :job, :map, required: true
  attr :harness, :map, required: true

  defp provision_failed(assigns) do
    assigns = assign(assigns, :hint, diagnose(last_worker_error(assigns.job)))

    ~H"""
    <section class="rounded-lg border border-error/40 bg-error/5 p-5">
      <p class="text-sm font-semibold text-error">Provisioning failed</p>

      <p class="mt-2 text-sm text-base-content/80">
        <%= if @hint do %>
          {@hint}
        <% else %>
          We couldn't bring this brain online. Try again — and if it keeps happening, get in touch.
        <% end %>
      </p>

      <.link
        navigate={~p"/workspace/harnesses/#{@harness.id}/confirmation?intent=reprovision"}
        class="mt-4 inline-block px-4 py-2 rounded-full bg-primary text-primary-content text-sm font-medium hover:bg-primary/90 transition-colors"
      >
        Try again
      </.link>
    </section>
    """
  end

  attr :entries, :list, required: true

  defp setup_log(assigns) do
    ~H"""
    <details class="mt-6 group">
      <summary class="cursor-pointer text-xs text-base-content/50 hover:text-base-content/80 select-none">
        <span class="group-open:hidden">▸ Setup details</span>
        <span class="hidden group-open:inline">▾ Setup details</span>
        <span class="ml-2 opacity-50">{length(@entries)} events</span>
      </summary>
      <ol class="mt-2 bg-base-200/50 rounded-md max-h-64 overflow-y-auto text-xs font-mono divide-y divide-base-300/40">
        <li :for={{at, msg} <- @entries} class="flex gap-3 px-3 py-1.5">
          <span class="opacity-40 shrink-0">{format_time(at)}</span>
          <span class="break-all">{msg}</span>
        </li>
      </ol>
    </details>
    """
  end
end
