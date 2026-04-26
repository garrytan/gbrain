defmodule GStackWeb.Workspace.BrainShowLive do
  @moduledoc """
  Brain detail — see your brain, watch it provision, chat with it.

  Live signal sources, in order of preference:

    1. **PubSub events** broadcast on the brain's topic — step logs,
       status transitions, and chat messages arrive in near-real-time.
    2. **2-second poll fallback** — re-reads the brain row so the page
       converges even when broadcasts miss (cluster boundaries, process
       crashes, etc.).

  Chat is **multi-player**: any org member viewing this brain sees
  every message in the same thread. User messages carry the sender's
  name; brain replies are attributed to the brain itself.
  """

  use GStackWeb, :live_view

  alias GStack.{Brains, Orgs}
  alias GStack.Brains.Brain
  alias GStack.OpenClaw.Message, as: OpenClawMessage
  alias GStackWeb.Workspace.Layout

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
             |> assign(:rename_form, to_form(%{"name" => brain.name}, as: :brain))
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
  def handle_event("delete", _params, socket) do
    case Brains.delete(socket.assigns.brain) do
      :ok ->
        {:noreply,
         socket
         |> put_flash(:info, "Brain deleted.")
         |> redirect(to: ~p"/workspace")}

      {:error, reason} ->
        {:noreply, put_flash(socket, :error, "Couldn't delete: #{inspect(reason)}")}
    end
  end

  @impl true
  def handle_event("rename", %{"brain" => %{"name" => name}}, socket) do
    case Brains.update(socket.assigns.brain, %{"name" => name}) do
      {:ok, brain} ->
        brain = Brains.with_runtime(brain)

        {:noreply,
         socket
         |> assign(:brain, brain)
         |> assign(:page_title, brain.name)
         |> assign(:rename_form, to_form(%{"name" => brain.name}, as: :brain))
         |> put_flash(:info, "Renamed.")}

      {:error, changeset} ->
        {:noreply, assign(socket, :rename_form, to_form(changeset, as: :brain))}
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

  defp format_time(%DateTime{} = dt),
    do: dt |> DateTime.to_time() |> Time.truncate(:second) |> Time.to_iso8601()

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
    <div class="min-h-dvh flex flex-col">
      <Layout.header current_user={@user} />

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">{@org.name}</p>

        <.form
          for={@rename_form}
          phx-submit="rename"
          class="mt-1 flex items-baseline gap-3"
        >
          <input
            type="text"
            name="brain[name]"
            value={Phoenix.HTML.Form.input_value(@rename_form, :name)}
            class="display text-3xl md:text-4xl tracking-tight bg-transparent border-b border-transparent hover:border-base-content/20 focus:border-base-content/60 focus:outline-none transition-colors flex-1 min-w-0"
            aria-label="Brain name"
          />
          <button type="submit" class="text-xs opacity-50 hover:opacity-100">
            save
          </button>
        </.form>

        <div class="mt-4 flex items-center gap-3">
          <span class={"inline-block w-2.5 h-2.5 rounded-full " <> status_dot_class(@status)}></span>
          <span class="display text-sm">{status_label(@status)}</span>
        </div>

        <details
          :if={@status != :running or @log != []}
          class="mt-4 group"
        >
          <summary class="cursor-pointer text-xs text-base-content/50 hover:text-base-content/80 select-none">
            <span class="group-open:hidden">▸ Setup details</span>
            <span class="hidden group-open:inline">▾ Setup details</span>
            <span class="ml-2 opacity-50">{length(@log)} events</span>
          </summary>
          <div :if={@log == []} class="mt-2 px-3 py-2 text-xs text-base-content/50 italic">
            Provisioning steps and status transitions stream here.
          </div>
          <ol
            :if={@log != []}
            class="mt-2 bg-base-200/50 rounded-md max-h-64 overflow-y-auto text-xs font-mono divide-y divide-base-300/40"
          >
            <li :for={{at, msg} <- @log} class="flex gap-3 px-3 py-1.5">
              <span class="opacity-40 shrink-0">{format_time(at)}</span>
              <span class="break-all">{msg}</span>
            </li>
          </ol>
        </details>

        <section
          :if={worker_failed?(@provision_job)}
          class="mt-6 rounded-lg border border-error/40 bg-error/5 p-5"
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

          <p class="mt-3 text-xs text-base-content/60">
            Use the Reprovision button below after fixing the underlying issue.
          </p>
        </section>

        <section class="mt-10">
          <%= if @status == :running do %>
            <ul
              :if={@messages != []}
              id="chat-thread"
              class="space-y-5 mb-6"
              phx-update="replace"
            >
              <li :for={msg <- @messages} class="flex gap-3">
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
                  <p class="mt-1 whitespace-pre-wrap break-words">{msg.content}</p>
                </div>
              </li>
            </ul>

            <div :if={@messages == []} class="mb-6 text-center text-base-content/50 py-10">
              No messages yet. Say something to your brain.
            </div>

            <div :if={@awaiting_reply?} class="flex gap-3 mb-6" aria-live="polite">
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

            <.form for={@chat_form} phx-submit="send" class="flex gap-2">
              <input
                type="text"
                name="chat[content]"
                value={Phoenix.HTML.Form.input_value(@chat_form, :content)}
                placeholder="Send a message…"
                autocomplete="off"
                autofocus
                class="flex-1 px-4 py-3 rounded-full border border-base-content/15 focus:border-base-content/50 focus:outline-none"
              />
              <button type="submit" class="btn btn-primary rounded-full px-5">
                Send
              </button>
            </.form>
          <% else %>
            <div class="rounded-lg border border-base-content/10 p-8 text-center">
              <p class="text-base-content/70">Your brain isn't ready yet.</p>
              <p class="mt-1 text-sm text-base-content/50">
                Chat opens up as soon as the brain is running.
              </p>
            </div>
          <% end %>
        </section>

        <section class="mt-10 flex items-center gap-4 text-sm">
          <.link navigate={~p"/workspace"} class="opacity-60 hover:opacity-100">
            ← Your brains
          </.link>

          <button
            :if={@status not in [:running, :provisioning]}
            phx-click="reprovision"
            data-confirm="Wipe the current machine and try provisioning again?"
            class="opacity-60 hover:opacity-100"
          >
            Reprovision
          </button>

          <button
            phx-click="delete"
            data-confirm="Delete this brain permanently?"
            class="ml-auto opacity-40 hover:text-error hover:opacity-100"
          >
            Delete brain
          </button>
        </section>
      </main>
    </div>
    """
  end
end
