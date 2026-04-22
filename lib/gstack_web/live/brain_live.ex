defmodule GStackWeb.BrainLive do
  @moduledoc """
  The brain dashboard — boot progress, then chat.

  After "Turn brain on", streams provisioning progress step by step.
  Once the brain is up, drops a chat interface so the user can start
  talking to it immediately.
  """

  use GStackWeb, :live_view

  require Logger

  alias GStack.{Abilities, Channels, Infra.GBrain, Tenants}

  @provision_steps [
    :creating_storage,
    :starting_machine,
    :booting,
    :connecting_channels,
    :activating_ability
  ]

  @impl true
  def mount(_params, _session, socket) do
    case socket.assigns[:current_tenant] do
      nil ->
        {:ok, redirect(socket, to: ~p"/")}

      tenant ->
        if connected?(socket) do
          Phoenix.PubSub.subscribe(GStack.PubSub, "tenant:#{tenant.id}")
        end

        {:ok, load(socket, tenant)}
    end
  end

  @impl true
  def handle_info(:ready, socket) do
    tenant = Tenants.get!(socket.assigns.current_tenant.id)
    {:noreply, load(socket, tenant)}
  end

  def handle_info({:provision_progress, step}, socket) do
    completed = socket.assigns.completed_steps

    completed =
      if socket.assigns.provision_step && socket.assigns.provision_step != step do
        [socket.assigns.provision_step | completed]
      else
        completed
      end

    {:noreply,
     socket
     |> assign(:provision_step, step)
     |> assign(:completed_steps, completed)}
  end

  def handle_info({ref, {:brain_reply, text}}, socket) when is_reference(ref) do
    Process.demonitor(ref, [:flush])
    {:noreply, finish_reply(socket, text)}
  end

  def handle_info({:DOWN, ref, :process, _pid, reason}, socket) do
    if socket.assigns[:sending_ref] == ref do
      Logger.warning("brain chat task crashed: #{inspect(reason)}")
      {:noreply, finish_reply(socket, "Something went wrong. Try again.")}
    else
      {:noreply, socket}
    end
  end

  def handle_info({:slow_hint, ref}, socket) do
    if socket.assigns[:sending_ref] == ref and socket.assigns[:sending?] do
      {:noreply, assign(socket, sending_slow?: true)}
    else
      {:noreply, socket}
    end
  end

  @impl true
  def handle_event("provision", _params, socket) do
    tenant = socket.assigns.current_tenant

    case Tenants.enqueue_provision(tenant) do
      {:ok, _tenant} ->
        tenant = Tenants.get!(tenant.id)
        {:noreply, load(socket, tenant)}

      {:error, _} ->
        {:noreply, put_flash(socket, :error, "Failed to start provisioning.")}
    end
  end

  def handle_event("send_message", %{"message" => ""}, socket), do: {:noreply, socket}

  def handle_event("send_message", %{"message" => text}, socket) do
    tenant = socket.assigns.current_tenant

    messages =
      socket.assigns.messages ++
        [%{role: :user, text: text}, %{role: :brain, text: nil}]

    tenant_id = tenant.id
    machine_id = tenant.machine_id

    task =
      Task.Supervisor.async_nolink(GStack.ChatTaskSupervisor, fn ->
        result =
          case GBrain.ask(machine_id, text) do
            {:ok, reply} ->
              reply

            {:error, reason} ->
              Logger.warning("openclaw exec failed",
                reason: inspect(reason),
                tenant_id: tenant_id
              )

              "I couldn't process that right now. Try again in a moment."
          end

        {:brain_reply, result}
      end)

    slow_hint_ms = get_in(Application.get_env(:gstack, :openclaw, []), [:slow_hint_ms]) || 5_000
    Process.send_after(self(), {:slow_hint, task.ref}, slow_hint_ms)

    {:noreply,
     assign(socket,
       messages: messages,
       sending?: true,
       sending_slow?: false,
       sending_ref: task.ref,
       sending_pid: task.pid
     )}
  end

  def handle_event("cancel_message", _params, socket) do
    case socket.assigns[:sending_pid] do
      pid when is_pid(pid) ->
        Process.exit(pid, :kill)

      _ ->
        :noop
    end

    {:noreply, finish_reply(socket, "Cancelled.")}
  end

  defp finish_reply(socket, text) do
    messages =
      socket.assigns.messages
      |> Enum.map(fn
        %{role: :brain, text: nil} -> %{role: :brain, text: text}
        msg -> msg
      end)

    assign(socket,
      messages: messages,
      sending?: false,
      sending_slow?: false,
      sending_ref: nil,
      sending_pid: nil
    )
  end

  defp load(socket, tenant) do
    connected = tenant.connected_channels || %{}
    {connected_list, _} = Channels.split_by_connection(connected)
    ability = tenant.ability && Abilities.get(tenant.ability)

    socket
    |> assign(:current_tenant, tenant)
    |> assign(:tenant_status, tenant.status)
    |> assign(:ability, ability)
    |> assign(:connected_channels, connected_list)
    |> assign(:provision_step, nil)
    |> assign(:completed_steps, [])
    |> assign(:messages, [])
    |> assign(:sending?, false)
    |> assign(:sending_slow?, false)
    |> assign(:sending_ref, nil)
    |> assign(:sending_pid, nil)
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <.top_bar tenant={@current_tenant} current_user={@current_user} />

      <main class="flex-1 flex items-center justify-center px-6 py-10">
        <div class="w-full max-w-xl">
          <.brain_state
            tenant_status={@tenant_status}
            provision_step={@provision_step}
            completed_steps={@completed_steps}
            ability={@ability}
            connected_channels={@connected_channels}
            messages={@messages}
            sending?={@sending?}
            sending_slow?={@sending_slow?}
          />
        </div>
      </main>
    </div>
    """
  end

  # ── Top bar ──────────────────────────────────────────────────────

  attr :tenant, :map, required: true
  attr :current_user, :any, default: nil

  defp top_bar(assigns) do
    ~H"""
    <header class="max-w-5xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
      <.link navigate={~p"/"} class="display text-2xl tracking-tight">gbrain</.link>

      <div class="flex items-center gap-5 text-sm">
        <.link
          :if={@current_user}
          navigate={~p"/account"}
          class="opacity-60 hover:opacity-100 transition-opacity"
        >
          Account
        </.link>
        <.link
          href={~p"/session"}
          method="delete"
          class="opacity-50 hover:opacity-100 transition-opacity"
        >
          Sign out
        </.link>
      </div>
    </header>
    """
  end

  # ── Brain state machine ──────────────────────────────────────────

  attr :tenant_status, :atom, required: true
  attr :provision_step, :atom, default: nil
  attr :completed_steps, :list, default: []
  attr :ability, :map, default: nil
  attr :connected_channels, :list, default: []
  attr :messages, :list, default: []
  attr :sending?, :boolean, default: false
  attr :sending_slow?, :boolean, default: false

  # 1. Pending — user just paid, brain not started yet
  defp brain_state(%{tenant_status: :pending} = assigns) do
    ~H"""
    <div class="rise rise-1 text-center">
      <p class="text-sm text-primary mb-3">Your brain is ready to go</p>
      <h1 class="display text-4xl md:text-5xl leading-tight">
        Turn it on<span class="display-italic">.</span>
      </h1>
      <p class="mt-6 text-base-content/70">
        One click and your brain starts learning from your Google data.
      </p>
      <button phx-click="provision" class="btn btn-primary rounded-full h-12 px-7 mt-8">
        Turn brain on
      </button>
    </div>
    """
  end

  # 2. Provisioning — show step-by-step progress
  defp brain_state(%{tenant_status: :provisioning} = assigns) do
    assigns = assign(assigns, :steps, provision_steps(assigns))

    ~H"""
    <div class="rise rise-1">
      <h1 class="display text-3xl md:text-4xl leading-tight mb-10 text-center">
        Waking up your brain<span class="display-italic">.</span>
      </h1>

      <div class="space-y-5 max-w-sm mx-auto">
        <div :for={step <- @steps} class={"provision-step #{step.state}"}>
          <span class="step-indicator">
            <%= case step.state do %>
              <% :done -> %>
                <span class="step-done">✓</span>
              <% :active -> %>
                <span class="step-active breathe">●</span>
              <% :pending -> %>
                <span class="step-pending">○</span>
            <% end %>
          </span>
          <span class="step-label">{step.label}</span>
        </div>
      </div>
    </div>
    """
  end

  # 3. Ready — chat interface
  defp brain_state(assigns) do
    ~H"""
    <div class="rise rise-1">
      <div class="text-center mb-8">
        <p class="text-sm text-accent mb-2">
          <span class="inline-flex items-center gap-2">
            <span class="w-1.5 h-1.5 rounded-full bg-accent"></span> Live
          </span>
        </p>
        <h1 class="display text-3xl leading-tight">
          Your brain is ready<span class="display-italic">.</span>
        </h1>
      </div>

      <div class="chat-container">
        <div class="chat-messages" id="chat-messages" phx-hook="ScrollBottom">
          <%= if @messages == [] do %>
            <div class="text-center py-12 text-base-content/40">
              <p class="body-serif text-lg italic">Say something — your brain is listening.</p>
            </div>
          <% else %>
            <div :for={{msg, i} <- Enum.with_index(@messages)} id={"msg-#{i}"} class={"chat-msg chat-msg-#{msg.role}"}>
              <%= cond do %>
                <% is_nil(msg.text) -> %>
                  <div class="chat-bubble chat-bubble-brain chat-bubble-thinking">
                    <span class="thinking-dots" aria-label="Thinking">
                      <span></span><span></span><span></span>
                    </span>
                    <%= if @sending_slow? do %>
                      <div class="text-xs text-base-content/40 mt-2">
                        Thinking — this usually takes 10–15 seconds.
                      </div>
                      <button
                        type="button"
                        phx-click="cancel_message"
                        class="text-xs text-base-content/60 hover:text-base-content mt-1 underline"
                      >
                        Cancel
                      </button>
                    <% end %>
                  </div>
                <% msg.role == :brain -> %>
                  <div class="chat-bubble chat-bubble-brain chat-prose">
                    {raw(render_markdown(msg.text))}
                  </div>
                <% true -> %>
                  <div class={"chat-bubble chat-bubble-#{msg.role}"}>{msg.text}</div>
              <% end %>
            </div>
          <% end %>
        </div>

        <form phx-submit="send_message" class="chat-input-bar">
          <input
            type="text"
            name="message"
            placeholder="Talk to your brain..."
            autocomplete="off"
            autofocus
            disabled={@sending?}
            class="chat-input"
            phx-debounce="100"
          />
          <button type="submit" class="chat-send" disabled={@sending?}>
            →
          </button>
        </form>
      </div>

      <div class="mt-6 flex items-center justify-center gap-3 text-xs text-base-content/40">
        <span :for={c <- @connected_channels} class="flex items-center gap-1">
          <span class="ornament text-xs">{c.ornament}</span>
          {c.title}
        </span>
      </div>
    </div>
    """
  end

  # ── Provision step helpers ───────────────────────────────────────

  defp provision_steps(assigns) do
    current = assigns.provision_step
    completed = assigns.completed_steps || []

    @provision_steps
    |> Enum.map(fn step ->
      %{
        id: step,
        label: step_label(step, assigns),
        state:
          cond do
            step in completed -> :done
            step == current -> :active
            true -> :pending
          end
      }
    end)
  end

  defp step_label(:creating_storage, _), do: "Creating storage"
  defp step_label(:starting_machine, _), do: "Starting machine"
  defp step_label(:booting, _), do: "Booting up"

  defp step_label(:connecting_channels, %{connected_channels: channels}) do
    names = Enum.map(channels, & &1.title) |> Enum.join(" & ")
    if names == "", do: "Connecting channels", else: "Connecting #{names}"
  end

  defp step_label(:activating_ability, %{ability: %{title: title}}), do: "Starting #{title}"
  defp step_label(:activating_ability, _), do: "Activating ability"

  # ── Markdown rendering for brain replies ─────────────────────────

  # Agent output is LLM-generated — treat it as untrusted and strip
  # any raw HTML tags the model might have emitted. `escape: true`
  # tells Earmark to HTML-encode instead of passing through.
  @doc false
  def render_markdown(nil), do: ""

  def render_markdown(text) when is_binary(text) do
    # smartypants: false — keep literal apostrophes/quotes from LLM output
    # intact instead of auto-curling them into Unicode smart quotes.
    case Earmark.as_html(text, compact_output: true, escape: true, smartypants: false) do
      {:ok, html, _} -> html
      {:error, html, _} -> html
    end
  end
end
