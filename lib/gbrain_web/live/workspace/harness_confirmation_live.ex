defmodule GBrainWeb.Workspace.HarnessConfirmationLive do
  @moduledoc """
  The brain's confirmation resource — `…/confirmation?intent=…`.

  GET renders the confirmation page (via `ConfirmationComponent`).
  POST with `answer=yes` performs the action keyed by `intent`;
  `answer=no` returns to the brain's settings.

  Admin-only — V1 lets any org admin confirm any intent.

  ## Supported intents

    * `destroy` — permanently delete the brain (Stripe cancel + Fly
      destroy + DB row). High stakes. `:type_subject_name` challenge.
    * `reprovision` — wipe the current machine + volume and re-enqueue
      provisioning. Used as the recovery path on a stuck brain. `:click`
      challenge — the user is already in a failure state and we don't
      want to add friction to recovery.

  Adding a new intent: extend `valid_intent?/1`, add an
  `intent_assigns/2` clause, and a `dispatch/3` clause. The
  ConfirmationComponent absorbs everything else.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Harnesses, Orgs}
  alias GBrainWeb.Workspace.HarnessAccess
  import GBrainWeb.ConfirmationComponent

  @impl true
  def mount(%{"harness_id" => harness_id} = params, _session, socket) do
    user = socket.assigns[:current_user]
    intent = params["intent"] || "destroy"

    with {:ok, harness, org} <- HarnessAccess.authorize(user, harness_id),
         true <- Orgs.admin?(org, user) || {:not_admin, org},
         :ok <- valid_intent?(intent) do
      harness = Harnesses.with_runtime(harness)

      {:ok,
       socket
       |> assign(:user, user)
       |> assign(:harness, harness)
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
    %{harness: harness, challenge: challenge} = socket.assigns

    ready? =
      case challenge do
        :type_subject_name -> typed == harness.name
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
    %{harness: harness, intent: intent, challenge: challenge} = socket.assigns

    cond do
      answer != "yes" ->
        {:noreply, redirect(socket, to: ~p"/workspace/harnesses/#{harness.id}/settings")}

      challenge == :type_subject_name and typed != harness.name ->
        # Server-side guard. Mirrors the live `confirm_ready?` check so a
        # non-JS client (or a determined-but-mistaken one) can't bypass.
        {:noreply,
         socket
         |> put_flash(:error, "Type the agent name exactly to confirm.")
         |> assign(:confirm_form, build_form(typed))}

      true ->
        dispatch(intent, socket)
    end
  end

  # ── PubSub (watch mode) ─────────────────────────────────────────

  @impl true
  def handle_info({:harness_event, :status, :destroyed}, socket) do
    # Brain row is gone — switch to :done. The user picks when to
    # leave (auto-redirects break screen-reader focus + back-button
    # intent); the component renders a "Back to {org}" button.
    {:noreply,
     socket
     |> assign(:state, :done)
     |> assign(:heading, "#{socket.assigns.harness.name} destroyed.")
     |> assign(
       :progress_items,
       Enum.map(socket.assigns.progress_items, &Map.put(&1, :status, :done))
     )}
  end

  def handle_info({:harness_event, :status, _other}, socket), do: {:noreply, socket}
  def handle_info({:harness_event, :log, _}, socket), do: {:noreply, socket}
  def handle_info({:harness_event, :pending, _}, socket), do: {:noreply, socket}
  def handle_info({:harness_event, :message, _}, socket), do: {:noreply, socket}

  @impl true
  def render(assigns) do
    ~H"""
    <.confirmation
      heading={@heading}
      subject_label="agent"
      subject_name={@harness.name}
      consequences={@consequences}
      tone={:destructive}
      challenge={@challenge}
      confirm_form={@confirm_form}
      confirm_ready?={@confirm_ready?}
      confirm_label={@confirm_label}
      cancel_label={@cancel_label}
      cancel_path={~p"/workspace/harnesses/#{@harness.id}/settings"}
      state={@state}
      progress_items={@progress_items}
      progress_heading="Tearing down"
      done_label={"#{@harness.name} has been destroyed."}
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
  defp valid_intent?("reprovision"), do: :ok
  defp valid_intent?(_), do: {:error, :unknown_intent}

  defp assign_intent(socket, "destroy") do
    harness = socket.assigns.harness

    socket
    |> assign(:page_title, "Destroy #{harness.name}?")
    |> assign(:heading, "Destroy #{harness.name}?")
    |> assign(:challenge, :type_subject_name)
    |> assign(:confirm_label, "Destroy #{harness.name}")
    |> assign(:cancel_label, "Keep this brain")
    |> assign(
      :body_text,
      "You're about to permanently destroy this harness. This cannot be undone — even by support."
    )
    |> assign(:consequences, [
      "Agent ##{harness.id} (#{harness.name}) is permanently destroyed.",
      "All chat history, sessions, and agent memory on its volume are erased.",
      "The Stripe subscription is canceled — billing stops immediately.",
      "Other agents in this org are unaffected."
    ])
  end

  defp assign_intent(socket, "reprovision") do
    harness = socket.assigns.harness

    socket
    |> assign(:page_title, "Reprovision #{harness.name}?")
    |> assign(:heading, "Reprovision #{harness.name}?")
    |> assign(:challenge, :click)
    |> assign(:confirm_label, "Reprovision")
    |> assign(:cancel_label, "Keep current state")
    |> assign(
      :body_text,
      "Provisioning got stuck. Reprovisioning gives this brain a fresh container and volume."
    )
    |> assign(:consequences, [
      "The current machine and volume are destroyed.",
      "Any chat history or agent memory on the volume is erased — usually nothing, since provisioning never finished.",
      "The Stripe subscription is unaffected.",
      "A new provision job is enqueued; refresh after a minute or two."
    ])
  end

  defp dispatch("destroy", socket) do
    %{harness: harness, user: user} = socket.assigns

    # Subscribe BEFORE enqueueing so we don't miss the final
    # `:destroyed` broadcast that fires after the worker deletes the
    # brain row. The watcher stays mounted; the LV redirects back to
    # the org dashboard once the brain row is gone.
    :ok = Harnesses.subscribe(harness.id)

    {:ok, _job} = GBrain.Workers.DeleteHarness.enqueue(harness, confirmed_by_user_id: user.id)

    {:noreply,
     socket
     |> assign(:state, :watching)
     |> assign(:heading, "Destroying #{harness.name}…")
     |> assign(:progress_items, [
       %{id: {:harness, harness.id}, label: ~s|Harness "#{harness.name}"|, status: :in_progress}
     ])}
  end

  defp dispatch("reprovision", socket) do
    %{harness: harness} = socket.assigns

    case GBrain.Workers.ProvisionHarness.reset(harness) do
      {:ok, _job} ->
        {:noreply,
         socket
         |> put_flash(:info, "Reprovisioning #{harness.name}. Watch the details panel.")
         |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")}

      {:error, reason} ->
        require Logger

        Logger.warning(
          "[brain_confirmation] reprovision failed for harness=#{harness.id}: #{inspect(reason)}"
        )

        {:noreply,
         socket
         |> put_flash(:error, "Couldn't reprovision right now. Try again in a moment.")
         |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")}
    end
  end

  defp build_form(typed) do
    Phoenix.HTML.FormData.to_form(
      %{"confirmation_text" => typed, "answer" => "yes"},
      as: :confirmation
    )
  end
end
