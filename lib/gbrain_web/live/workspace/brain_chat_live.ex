defmodule GBrainWeb.Workspace.BrainChatLive do
  @moduledoc """
  Brain chat — talk to a brain. The page IS the chat: full-height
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

  alias GBrain.{Brains, Orgs}
  alias GBrain.Brains.Brain
  alias GBrain.OpenClaw.Message, as: OpenClawMessage

  @poll_ms 2_000
  @max_log_lines 500

  @impl true
  def mount(%{"brain_id" => brain_id}, _session, socket) do
    user = socket.assigns[:current_user]

    brain =
      case Integer.parse(brain_id) do
        {id, ""} -> Brains.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to view this brain.")
         |> redirect(to: ~p"/")}

      is_nil(brain) ->
        {:ok,
         socket
         |> put_flash(:error, "Brain not found.")
         |> redirect(to: ~p"/workspace")}

      true ->
        org = Orgs.get(brain.org_id)

        cond do
          is_nil(org) or not Orgs.member?(org, user) ->
            {:ok,
             socket
             |> put_flash(:error, "You don't have access to that brain.")
             |> redirect(to: ~p"/workspace")}

          true ->
            if connected?(socket) do
              :ok = Brains.subscribe(brain)
              schedule_poll()
            end

            brain = Brains.with_runtime(brain)
            messages = Brains.list_messages(brain)

            {:ok,
             socket
             |> assign(:page_title, brain.name)
             |> assign(:user, user)
             |> assign(:brain, brain)
             |> assign(:status, machine_status(brain))
             |> assign(:provision_job, Brains.last_provision_job(brain))
             |> assign(:chat_form, to_form(%{"content" => ""}, as: :chat))
             |> assign(:messages, messages)
             |> assign(:awaiting_reply?, Brains.thinking?(brain))
             |> assign(:gateway_flapping?, gateway_flapping_from_history?(messages))
             |> assign(:log, [])}
        end
    end
  end

  # ── Event handlers ──────────────────────────────────────────────

  @impl true
  def handle_info(:poll, socket) do
    schedule_poll()

    case Brains.get(socket.assigns.brain.id) do
      nil ->
        {:noreply,
         socket
         |> put_flash(:error, "Brain was deleted.")
         |> redirect(to: ~p"/workspace")}

      brain ->
        brain = Brains.with_runtime(brain)
        status = machine_status(brain)

        {:noreply,
         socket
         |> assign(:brain, brain)
         |> assign(:status, status)
         |> assign(:provision_job, Brains.last_provision_job(brain))}
    end
  end

  @impl true
  def handle_info({:brain_event, :log, message}, socket) do
    {:noreply, append_log(socket, message)}
  end

  @impl true
  def handle_info({:brain_event, :status, status}, socket) do
    {:noreply, assign(socket, :status, status)}
  end

  @impl true
  def handle_info({:brain_event, :pending, pending?}, socket) do
    {:noreply, assign(socket, :awaiting_reply?, pending?)}
  end

  @impl true
  def handle_info({:brain_event, :message, msg}, socket) do
    msg = ensure_user_loaded(msg)

    socket =
      socket
      |> update(:messages, fn msgs -> append_unique(msgs, msg) end)
      |> then(fn s ->
        if msg.role == :assistant, do: assign(s, :awaiting_reply?, false), else: s
      end)
      |> apply_gateway_signal(msg)

    {:noreply, socket}
  end

  @impl true
  def handle_event("reprovision", _params, socket) do
    case Brains.reset(socket.assigns.brain) do
      {:ok, _job} ->
        brain = Brains.with_runtime(socket.assigns.brain)

        {:noreply,
         socket
         |> assign(:brain, brain)
         |> assign(:status, machine_status(brain))
         |> assign(:provision_job, Brains.last_provision_job(brain))
         |> put_flash(:info, "Reprovisioning. Watch the details panel.")}

      {:error, reason} ->
        {:noreply, put_flash(socket, :error, "Couldn't reprovision: #{inspect(reason)}")}
    end
  end

  @impl true
  def handle_event("send", %{"chat" => %{"content" => content}}, socket) do
    case Brains.send_message(socket.assigns.brain, socket.assigns.user, content) do
      {:ok, msg} ->
        {:noreply,
         socket
         |> update(:messages, fn msgs -> append_unique(msgs, msg) end)
         |> assign(:chat_form, to_form(%{"content" => ""}, as: :chat))
         |> assign(:awaiting_reply?, true)}

      {:error, :empty} ->
        {:noreply, socket}

      {:error, :no_machine} ->
        {:noreply, put_flash(socket, :error, "Brain isn't running yet.")}

      {:error, _changeset} ->
        {:noreply, put_flash(socket, :error, "Couldn't send.")}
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

  defp ensure_user_loaded(
         %OpenClawMessage{role: :user, user: %Ecto.Association.NotLoaded{}} = msg
       ),
       do: GBrain.Repo.preload(msg, :user)

  defp ensure_user_loaded(msg), do: msg

  defp append_unique(msgs, %OpenClawMessage{id: id} = msg) do
    if Enum.any?(msgs, &(&1.id == id)), do: msgs, else: msgs ++ [msg]
  end

  defp machine_status(%Brain{machine: nil}), do: :no_machine
  defp machine_status(%Brain{machine: m}), do: m.status

  # The DB knows the *machine* is running. The chat view also knows whether
  # the *gateway* (the openclaw daemon inside that machine) is currently
  # serving — by watching the message stream. A failed reply lands as a
  # :system message; a successful reply lands as :assistant. We piggyback on
  # those signals to flip the sidebar pill between "Running" and "Degraded"
  # without polling. When the agent isn't really reachable, the user sees it.
  defp apply_gateway_signal(socket, %OpenClawMessage{role: :system, content: content}) do
    if gateway_failure_message?(content),
      do: assign(socket, :gateway_flapping?, true),
      else: socket
  end

  defp apply_gateway_signal(socket, %OpenClawMessage{role: :assistant}),
    do: assign(socket, :gateway_flapping?, false)

  defp apply_gateway_signal(socket, _), do: socket

  defp gateway_failure_message?(content) when is_binary(content) do
    String.starts_with?(content, "Brain didn't reply") or
      String.starts_with?(content, "Brain crashed") or
      String.contains?(content, "gateway closed") or
      String.contains?(content, "Gateway agent failed")
  end

  defp gateway_failure_message?(_), do: false

  # On mount, check the recent history: if the most recent system/assistant
  # signal was a gateway failure, start in degraded; otherwise start clean.
  defp gateway_flapping_from_history?(messages) when is_list(messages) do
    messages
    |> Enum.reverse()
    |> Enum.find(&(&1.role in [:assistant, :system]))
    |> case do
      %OpenClawMessage{role: :system, content: c} -> gateway_failure_message?(c)
      _ -> false
    end
  end

  # Status the sidebar pill renders. Layers gateway liveness over the DB's
  # machine status: if the machine is "running" but the gateway has been
  # flapping, show :degraded.
  defp display_status(:running, true), do: :degraded
  defp display_status(machine_status, _flapping?), do: machine_status

  defp status_label(:no_machine), do: "Not yet provisioned"
  defp status_label(:pending), do: "Queued"
  defp status_label(:provisioning), do: "Provisioning"
  defp status_label(:running), do: "Running"
  defp status_label(:degraded), do: "Degraded"
  defp status_label(:stopped), do: "Stopped"
  defp status_label(:destroyed), do: "Destroyed"

  defp status_dot_class(:running), do: "bg-success animate-none"
  defp status_dot_class(:provisioning), do: "bg-warning animate-pulse"
  defp status_dot_class(:pending), do: "bg-base-content/40 animate-pulse"
  defp status_dot_class(:degraded), do: "bg-warning animate-none"
  defp status_dot_class(:stopped), do: "bg-base-content/40"
  defp status_dot_class(:destroyed), do: "bg-error"
  defp status_dot_class(:no_machine), do: "bg-base-content/30"

  defp message_author(%OpenClawMessage{role: :assistant}, brain), do: brain.name

  defp message_author(%OpenClawMessage{user: %{name: name}}, _brain) when is_binary(name),
    do: name

  defp message_author(%OpenClawMessage{user: %{email: email}}, _brain), do: email
  defp message_author(_, _brain), do: "Someone"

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

  defp diagnose(error_string) when is_binary(error_string) do
    cond do
      String.contains?(error_string, "docker.sock") and
          String.contains?(error_string, "no such file") ->
        "Docker daemon isn't reachable. If you use Colima, run `colima start`. " <>
          "If you use Docker Desktop, start it. Then click Reprovision."

      String.contains?(error_string, "Cannot connect to the Docker daemon") ->
        "Docker daemon isn't running. Start it and click Reprovision."

      String.contains?(error_string, "Unable to find image") or
          String.contains?(error_string, "manifest unknown") ->
        "Runtime image gbrain-runtime:dev isn't built. Run `mix gbrain.runtime.build` " <>
          "and click Reprovision."

      true ->
        nil
    end
  end

  defp diagnose(_), do: nil

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar
        user={@user}
        brain={@brain}
        status={display_status(@status, @gateway_flapping?)}
      />

      <main class="flex-1 min-w-0 relative">
        <%= if @status == :running do %>
          <.chat_pane
            brain={@brain}
            messages={@messages}
            awaiting_reply?={@awaiting_reply?}
            chat_form={@chat_form}
          />
        <% else %>
          <.not_ready_pane provision_job={@provision_job} log={@log} />
        <% end %>
      </main>
    </div>
    """
  end

  # ── Function components ─────────────────────────────────────────
  # Page-private. If any of these grow beyond this LiveView's needs
  # (e.g. a global chat sidebar), promote to lib/gbrain_web/components/.

  attr :user, :map, required: true
  attr :brain, :map, required: true
  attr :status, :atom, required: true

  defp sidebar(assigns) do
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

      <div class="px-6 flex-1 min-h-0">
        <p class="display text-lg leading-tight break-words">{@brain.name}</p>
        <div class="mt-2 flex items-center gap-2">
          <span class={"inline-block w-1.5 h-1.5 rounded-full " <> status_dot_class(@status)}></span>
          <span class="text-[11px] opacity-60">{status_label(@status)}</span>
        </div>
      </div>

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

  attr :brain, :map, required: true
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
          <.message :for={msg <- @messages} msg={msg} brain={@brain} />
        </ul>

        <div :if={@messages == []} class="text-center text-base-content/50 py-20">
          No messages yet. Say something to your brain.
        </div>

        <.thinking_bubble :if={@awaiting_reply?} brain={@brain} />

        <%!-- Spacer so the last message clears the floating composer when tailing. --%>
        <div class="h-32"></div>
      </div>
    </div>

    <.composer chat_form={@chat_form} />
    """
  end

  attr :msg, :map, required: true
  attr :brain, :map, required: true

  defp message(%{msg: %{role: :system}} = assigns), do: system_message(assigns)

  defp message(assigns) do
    ~H"""
    <li class="flex gap-3">
      <.avatar role={@msg.role} initial={String.first(message_author(@msg, @brain))} />
      <div class="flex-1 min-w-0">
        <p class="text-xs text-base-content/60">
          <span class="font-medium">{message_author(@msg, @brain)}</span>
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
  attr :brain, :map, required: true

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

  attr :brain, :map, required: true

  defp thinking_bubble(assigns) do
    ~H"""
    <div class="mt-10 flex gap-3" aria-live="polite">
      <.avatar role={:assistant} initial={String.first(@brain.name)} />
      <div class="flex-1 min-w-0">
        <p class="text-xs text-base-content/60">
          <span class="font-medium">{@brain.name}</span>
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
  attr :log, :list, required: true

  defp not_ready_pane(assigns) do
    ~H"""
    <div class="absolute inset-0 overflow-y-auto px-6 py-12">
      <div class="max-w-3xl mx-auto">
        <.provision_failed :if={worker_failed?(@provision_job)} job={@provision_job} />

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

  attr :job, :map, required: true

  defp provision_failed(assigns) do
    ~H"""
    <section class="rounded-lg border border-error/40 bg-error/5 p-5">
      <p class="text-sm font-semibold text-error">Provisioning failed</p>

      <p
        :if={diagnose(last_worker_error(@job))}
        class="mt-2 text-sm text-base-content/80"
      >
        {diagnose(last_worker_error(@job))}
      </p>

      <details class="mt-3">
        <summary class="cursor-pointer text-xs text-base-content/50 hover:text-base-content/80">
          Full worker error (attempt {@job.attempt} / {@job.max_attempts})
        </summary>
        <pre class="mt-2 p-3 bg-base-200/50 rounded text-xs font-mono overflow-x-auto whitespace-pre-wrap">{last_worker_error(@job)}</pre>
      </details>

      <button
        phx-click="reprovision"
        data-confirm="Wipe the current machine and try provisioning again?"
        class="mt-4 inline-block px-4 py-2 rounded-full bg-primary text-primary-content text-sm font-medium hover:bg-primary/90 transition-colors"
      >
        Reprovision
      </button>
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
