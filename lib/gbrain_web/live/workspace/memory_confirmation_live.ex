defmodule GBrainWeb.Workspace.MemoryConfirmationLive do
  @moduledoc """
  The brain's confirmation resource — `…/confirmation?intent=…`.

  Mirror of `HarnessConfirmationLive`. V1 supports a single intent —
  `destroy` — and goes through the same `ConfirmationComponent`, with
  the same `:type_subject_name` challenge to make accidental clicks
  effectively impossible.

  Brain destroy doesn't have a "watch via PubSub" feedback loop the
  way harness destroy does (no per-memory event topic today), so we
  flip to `:done` immediately after the worker is enqueued and let
  the user navigate themselves.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Memories, Orgs}
  alias GBrainWeb.Workspace.MemoryAccess
  import GBrainWeb.ConfirmationComponent

  @impl true
  def mount(%{"memory_id" => memory_id} = params, _session, socket) do
    user = socket.assigns[:current_user]
    intent = params["intent"] || "destroy"

    with {:ok, memory, org} <- MemoryAccess.authorize(user, memory_id),
         true <- Orgs.admin?(org, user) || {:not_admin, org},
         :ok <- valid_intent?(intent) do
      memory = Memories.with_runtime(memory)

      {:ok,
       socket
       |> assign(:user, user)
       |> assign(:memory, memory)
       |> assign(:org, org)
       |> assign(:intent, intent)
       |> assign(:confirm_ready?, false)
       |> assign(:confirm_form, build_form(""))
       |> assign(:state, :awaiting)
       |> assign(:progress_items, [])
       |> assign_intent(intent)}
    else
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:not_admin, org} ->
        {:ok,
         socket
         |> put_flash(:error, "Only org admins can manage this brain.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}")}

      {:error, :unknown_intent} ->
        {:ok,
         socket
         |> put_flash(:error, "Unknown confirmation intent.")
         |> redirect(to: ~p"/workspace")}
    end
  end

  @impl true
  def handle_event("validate", %{"confirmation" => params}, socket) do
    typed = params["confirmation_text"] || ""
    %{memory: memory, challenge: challenge} = socket.assigns

    ready? =
      case challenge do
        :type_subject_name -> typed == memory.name
        :click -> true
      end

    {:noreply,
     socket
     |> assign(:confirm_ready?, ready?)
     |> assign(:confirm_form, build_form(typed))}
  end

  @impl true
  def handle_event("confirm", %{"confirmation" => params}, socket) do
    typed = params["confirmation_text"] || ""
    answer = params["answer"]
    %{memory: memory, intent: intent, challenge: challenge} = socket.assigns

    cond do
      answer != "yes" ->
        {:noreply, redirect(socket, to: ~p"/workspace/brains/#{memory.id}/settings")}

      challenge == :type_subject_name and typed != memory.name ->
        {:noreply,
         socket
         |> put_flash(:error, "Type the brain name exactly to confirm.")
         |> assign(:confirm_form, build_form(typed))}

      true ->
        dispatch(intent, socket)
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.confirmation
      heading={@heading}
      subject_label="brain"
      subject_name={@memory.name}
      consequences={@consequences}
      tone={:destructive}
      challenge={@challenge}
      confirm_form={@confirm_form}
      confirm_ready?={@confirm_ready?}
      confirm_label={@confirm_label}
      cancel_label={@cancel_label}
      cancel_path={~p"/workspace/brains/#{@memory.id}/settings"}
      state={@state}
      progress_items={@progress_items}
      progress_heading="Tearing down"
      done_label={"#{@memory.name} has been destroyed."}
      done_path={~p"/workspace/orgs/#{@org.id}"}
      done_button_label={"Back to #{@org.name}"}
    >
      <:body>
        <p>{@body_text}</p>
      </:body>
    </.confirmation>
    """
  end

  # ── Intents ─────────────────────────────────────────────────────────

  defp valid_intent?("destroy"), do: :ok
  defp valid_intent?(_), do: {:error, :unknown_intent}

  defp assign_intent(socket, "destroy") do
    memory = socket.assigns.memory

    socket
    |> assign(:page_title, "Destroy #{memory.name}?")
    |> assign(:heading, "Destroy #{memory.name}?")
    |> assign(:challenge, :type_subject_name)
    |> assign(:confirm_label, "Destroy #{memory.name}")
    |> assign(:cancel_label, "Keep this brain")
    |> assign(
      :body_text,
      "You're about to permanently destroy this brain. This cannot be undone — even by support."
    )
    |> assign(:consequences, [
      "Brain ##{memory.id} (#{memory.name}) is permanently destroyed.",
      "All notes and agent memory on its volume are erased.",
      "The Stripe subscription is canceled — billing stops immediately.",
      "Any agents that connect via MCP lose access immediately."
    ])
  end

  defp dispatch("destroy", socket) do
    %{memory: memory, user: user, org: org} = socket.assigns

    {:ok, _job} = GBrain.Workers.DeleteMemory.enqueue(memory, confirmed_by_user_id: user.id)

    # No per-memory PubSub topic today; flip straight to :done. The
    # worker tears down asynchronously; the user can refresh the org
    # dashboard to confirm the row is gone.
    {:noreply,
     socket
     |> assign(:state, :done)
     |> assign(:heading, "Destroying #{memory.name}…")
     |> assign(:progress_items, [
       %{id: {:memory, memory.id}, label: ~s|Brain "#{memory.name}"|, status: :in_progress}
     ])
     |> put_flash(
       :info,
       "Destruction enqueued. Refresh #{org.name} in a moment to confirm."
     )}
  end

  defp build_form(typed) do
    Phoenix.HTML.FormData.to_form(
      %{"confirmation_text" => typed, "answer" => "yes"},
      as: :confirmation
    )
  end
end
