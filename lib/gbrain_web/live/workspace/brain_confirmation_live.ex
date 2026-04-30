defmodule GBrainWeb.Workspace.BrainConfirmationLive do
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

  alias GBrain.{Brains, Orgs}
  alias GBrainWeb.Workspace.BrainAccess
  import GBrainWeb.ConfirmationComponent

  @impl true
  def mount(%{"brain_id" => brain_id} = params, _session, socket) do
    user = socket.assigns[:current_user]
    intent = params["intent"] || "destroy"

    with {:ok, brain, org} <- BrainAccess.authorize(user, brain_id),
         true <- Orgs.admin?(org, user) || {:not_admin, org},
         :ok <- valid_intent?(intent) do
      brain = Brains.with_runtime(brain)

      {:ok,
       socket
       |> assign(:user, user)
       |> assign(:brain, brain)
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
    %{brain: brain, challenge: challenge} = socket.assigns

    ready? =
      case challenge do
        :type_subject_name -> typed == brain.name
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
    %{brain: brain, intent: intent, challenge: challenge} = socket.assigns

    cond do
      answer != "yes" ->
        {:noreply, redirect(socket, to: ~p"/workspace/brains/#{brain.id}/settings")}

      challenge == :type_subject_name and typed != brain.name ->
        # Server-side guard. Mirrors the live `confirm_ready?` check so a
        # non-JS client (or a determined-but-mistaken one) can't bypass.
        {:noreply,
         socket
         |> put_flash(:error, "Type the brain name exactly to confirm.")
         |> assign(:confirm_form, build_form(typed))}

      true ->
        dispatch(intent, socket)
    end
  end

  # ── PubSub (watch mode) ─────────────────────────────────────────

  @impl true
  def handle_info({:brain_event, :status, :destroyed}, socket) do
    # The brain row is gone — done. Show "Done" briefly, then bail
    # back to the org dashboard.
    socket =
      socket
      |> assign(:state, :done)
      |> assign(:heading, "Destroyed #{socket.assigns.brain.name}.")
      |> assign(
        :progress_items,
        Enum.map(socket.assigns.progress_items, &Map.put(&1, :status, :done))
      )

    Process.send_after(self(), :redirect_after_destroy, 1500)
    {:noreply, socket}
  end

  def handle_info({:brain_event, :status, _other}, socket), do: {:noreply, socket}
  def handle_info({:brain_event, :log, _}, socket), do: {:noreply, socket}
  def handle_info({:brain_event, :pending, _}, socket), do: {:noreply, socket}
  def handle_info({:brain_event, :message, _}, socket), do: {:noreply, socket}

  @impl true
  def handle_info(:redirect_after_destroy, socket) do
    {:noreply, redirect(socket, to: ~p"/workspace/orgs/#{socket.assigns.org.id}")}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.confirmation
      heading={@heading}
      subject_label="brain"
      subject_name={@brain.name}
      consequences={@consequences}
      tone={:destructive}
      challenge={@challenge}
      confirm_form={@confirm_form}
      confirm_ready?={@confirm_ready?}
      confirm_label={@confirm_label}
      cancel_label={@cancel_label}
      cancel_path={~p"/workspace/brains/#{@brain.id}/settings"}
      state={@state}
      progress_items={@progress_items}
      progress_heading="Tearing down"
      done_label={"Brain destroyed. Sending you back to #{@org.name}…"}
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
    brain = socket.assigns.brain

    socket
    |> assign(:page_title, "Destroy #{brain.name}?")
    |> assign(:heading, "Destroy #{brain.name}?")
    |> assign(:challenge, :type_subject_name)
    |> assign(:confirm_label, "Destroy #{brain.name}")
    |> assign(:cancel_label, "Keep this brain")
    |> assign(
      :body_text,
      "You're about to permanently destroy this brain. This cannot be undone — even by support."
    )
    |> assign(:consequences, [
      "Brain ##{brain.id} (#{brain.name}) is permanently destroyed.",
      "All chat history, sessions, and agent memory on its volume are erased.",
      "The Stripe subscription is canceled — billing stops immediately.",
      "Other brains in this org are unaffected."
    ])
  end

  defp assign_intent(socket, "reprovision") do
    brain = socket.assigns.brain

    socket
    |> assign(:page_title, "Reprovision #{brain.name}?")
    |> assign(:heading, "Reprovision #{brain.name}?")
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
    %{brain: brain, user: user} = socket.assigns

    # Subscribe BEFORE enqueueing so we don't miss the final
    # `:destroyed` broadcast that fires after the worker deletes the
    # brain row. The watcher stays mounted; the LV redirects back to
    # the org dashboard once the brain row is gone.
    :ok = Brains.subscribe(brain.id)

    {:ok, _job} = Brains.enqueue_delete(brain, confirmed_by_user_id: user.id)

    {:noreply,
     socket
     |> assign(:state, :watching)
     |> assign(:heading, "Destroying #{brain.name}…")
     |> assign(:progress_items, [
       %{id: {:brain, brain.id}, label: ~s|Brain "#{brain.name}"|, status: :in_progress}
     ])}
  end

  defp dispatch("reprovision", socket) do
    %{brain: brain} = socket.assigns

    case Brains.reset(brain) do
      {:ok, _job} ->
        {:noreply,
         socket
         |> put_flash(:info, "Reprovisioning #{brain.name}. Watch the details panel.")
         |> redirect(to: ~p"/workspace/brains/#{brain.id}/chat")}

      {:error, reason} ->
        require Logger

        Logger.warning(
          "[brain_confirmation] reprovision failed for brain=#{brain.id}: #{inspect(reason)}"
        )

        {:noreply,
         socket
         |> put_flash(:error, "Couldn't reprovision right now. Try again in a moment.")
         |> redirect(to: ~p"/workspace/brains/#{brain.id}/chat")}
    end
  end

  defp build_form(typed) do
    Phoenix.HTML.FormData.to_form(
      %{"confirmation_text" => typed, "answer" => "yes"},
      as: :confirmation
    )
  end
end
