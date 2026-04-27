defmodule GStackWeb.Workspace.BrainChatLive do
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

  use GStackWeb, :live_view

  alias GStack.{Brains, Orgs}
  alias GStack.Brains.Brain
  alias GStack.OpenClaw.Message, as: OpenClawMessage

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
             |> assign(:org, org)
             |> assign(:brain, brain)
             |> assign(:status, machine_status(brain))
             |> assign(:provision_job, Brains.last_provision_job(brain))
             |> assign(:chat_form, to_form(%{"content" => ""}, as: :chat))
             |> assign(:messages, messages)
             |> assign(:awaiting_reply?, false)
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
  def handle_info({:brain_event, :message, msg}, socket) do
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
       do: GStack.Repo.preload(msg, :user)

  defp ensure_user_loaded(msg), do: msg

  defp append_unique(msgs, %OpenClawMessage{id: id} = msg) do
    if Enum.any?(msgs, &(&1.id == id)), do: msgs, else: msgs ++ [msg]
  end

  defp machine_status(%Brain{machine: nil}), do: :no_machine
  defp machine_status(%Brain{machine: m}), do: m.status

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

  # Whether a message belongs to the currently-signed-in user.
  # Drives right-aligned styling (your own messages sit on the right
  # like iMessage; everyone else — including the agent — is on the left).
  defp mine?(%OpenClawMessage{role: :user, user_id: uid}, %{id: uid}) when is_integer(uid),
    do: true

  defp mine?(_, _), do: false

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
        "Runtime image gbrain-runtime:dev isn't built. Run `mix gstack.runtime.build` " <>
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
          <p class="text-[10px] tracking-[0.22em] uppercase opacity-50">{@org.name}</p>
          <p class="display text-lg leading-tight mt-1 break-words">{@brain.name}</p>
          <div class="mt-2 flex items-center gap-2">
            <span class={"inline-block w-1.5 h-1.5 rounded-full " <> status_dot_class(@status)}>
            </span>
            <span class="text-[11px] opacity-60">{status_label(@status)}</span>
          </div>
        </div>

        <div class="px-6 py-5 text-sm">
          <.link
            navigate={~p"/workspace/account"}
            class="block opacity-70 hover:opacity-100 transition-opacity"
          >
            {@user.name || @user.email}
          </.link>
          <.link
            href={~p"/session"}
            method="delete"
            class="block mt-1 text-xs opacity-40 hover:opacity-100 transition-opacity"
          >
            Sign out
          </.link>
        </div>
      </aside>

      <main class="flex-1 min-w-0 relative">
        <%= if @status == :running do %>
          <div
            id="chat-thread"
            phx-hook="ChatScroll"
            class="absolute inset-0 overflow-y-auto px-6 pt-8"
          >
            <div class="max-w-3xl mx-auto">
              <ul :if={@messages != []} class="space-y-10">
                <li
                  :for={msg <- @messages}
                  class={"flex " <> if mine?(msg, @user), do: "justify-end", else: "justify-start"}
                >
                  <%= if mine?(msg, @user) do %>
                    <%!-- Right-aligned: your own messages. No avatar, time only — your
                         name is implied by the alignment (multi-player viewers see your
                         name on the *left* because it's not their message). --%>
                    <div class="max-w-[80%] text-right">
                      <p class="text-xs text-base-content/50">
                        {format_time(msg.inserted_at)}
                      </p>
                      <p class="mt-1 whitespace-pre-wrap break-words">{msg.content}</p>
                    </div>
                  <% else %>
                    <div class="flex gap-3 max-w-[85%]">
                      <div class={
                        "shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-xs " <>
                          if msg.role == :assistant, do: "bg-primary/15 text-primary",
                          else: "bg-base-200 text-base-content/70"
                      }>
                        {String.first(message_author(msg, @brain))}
                      </div>
                      <div class="flex-1 min-w-0">
                        <p class="text-xs text-base-content/60">
                          <span class="display">{message_author(msg, @brain)}</span>
                          <span class="ml-2 opacity-50">{format_time(msg.inserted_at)}</span>
                        </p>
                        <%= if msg.role == :assistant do %>
                          <div class="chat-prose mt-1 break-words">
                            {render_markdown(msg.content)}
                          </div>
                        <% else %>
                          <p class="mt-1 whitespace-pre-wrap break-words">{msg.content}</p>
                        <% end %>
                      </div>
                    </div>
                  <% end %>
                </li>
              </ul>

              <div :if={@messages == []} class="text-center text-base-content/50 py-20">
                No messages yet. Say something to your brain.
              </div>

              <div :if={@awaiting_reply?} class="mt-10 flex gap-3" aria-live="polite">
                <div class="shrink-0 w-8 h-8 rounded-full bg-primary/15 text-primary flex items-center justify-center text-xs">
                  {String.first(@brain.name)}
                </div>
                <div class="flex-1 min-w-0">
                  <p class="text-xs text-base-content/60">
                    <span class="display">{@brain.name}</span>
                    <span class="ml-2 opacity-50">thinking…</span>
                  </p>
                  <div class="mt-1 inline-flex items-center gap-1.5 px-4 py-3 rounded-2xl bg-primary/10">
                    <span
                      class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
                      style="animation-delay: 0ms"
                    >
                    </span>
                    <span
                      class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
                      style="animation-delay: 150ms"
                    >
                    </span>
                    <span
                      class="w-1.5 h-1.5 rounded-full bg-primary/70 animate-bounce"
                      style="animation-delay: 300ms"
                    >
                    </span>
                  </div>
                </div>
              </div>

              <%!-- Spacer so the last message clears the floating composer when tailing. --%>
              <div class="h-32"></div>
            </div>
          </div>

          <%!--
            Floating composer. The outer wrapper is pointer-events-none so the
            messages behind it stay clickable; the form re-enables them. The pill
            uses a translucent bg + backdrop-blur so content sliding underneath
            is visible-but-blurred (the "tailing" feeling the user asked for).

            The textarea + hook combo handles auto-grow, Enter-to-send (Shift+Enter
            for a newline), and an iOS-friendly clear-and-refocus that keeps the
            keyboard up across the submit roundtrip.
          --%>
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
        <% else %>
          <div class="absolute inset-0 overflow-y-auto px-6 py-12">
            <div class="max-w-3xl mx-auto">
              <section
                :if={worker_failed?(@provision_job)}
                class="rounded-lg border border-error/40 bg-error/5 p-5"
              >
                <p class="text-sm font-semibold text-error">Provisioning failed</p>

                <p
                  :if={diagnose(last_worker_error(@provision_job))}
                  class="mt-2 text-sm text-base-content/80"
                >
                  {diagnose(last_worker_error(@provision_job))}
                </p>

                <details class="mt-3">
                  <summary class="cursor-pointer text-xs text-base-content/50 hover:text-base-content/80">
                    Full worker error (attempt {@provision_job.attempt} / {@provision_job.max_attempts})
                  </summary>
                  <pre class="mt-2 p-3 bg-base-200/50 rounded text-xs font-mono overflow-x-auto whitespace-pre-wrap">{last_worker_error(@provision_job)}</pre>
                </details>

                <button
                  phx-click="reprovision"
                  data-confirm="Wipe the current machine and try provisioning again?"
                  class="mt-4 inline-block px-4 py-2 rounded-full bg-primary text-primary-content text-sm font-medium hover:bg-primary/90 transition-colors"
                >
                  Reprovision
                </button>
              </section>

              <div
                :if={not worker_failed?(@provision_job)}
                class="rounded-lg border border-base-content/10 p-8 text-center"
              >
                <p class="text-base-content/70">Your brain isn't ready yet.</p>
                <p class="mt-1 text-sm text-base-content/50">
                  Chat opens up as soon as the brain is running.
                </p>
              </div>

              <details :if={@log != []} class="mt-6 group">
                <summary class="cursor-pointer text-xs text-base-content/50 hover:text-base-content/80 select-none">
                  <span class="group-open:hidden">▸ Setup details</span>
                  <span class="hidden group-open:inline">▾ Setup details</span>
                  <span class="ml-2 opacity-50">{length(@log)} events</span>
                </summary>
                <ol class="mt-2 bg-base-200/50 rounded-md max-h-64 overflow-y-auto text-xs font-mono divide-y divide-base-300/40">
                  <li :for={{at, msg} <- @log} class="flex gap-3 px-3 py-1.5">
                    <span class="opacity-40 shrink-0">{format_time(at)}</span>
                    <span class="break-all">{msg}</span>
                  </li>
                </ol>
              </details>
            </div>
          </div>
        <% end %>
      </main>
    </div>
    """
  end
end
