defmodule GBrainWeb.Workspace.OrgConfirmationLive do
  @moduledoc """
  Org-level confirmation resource at
  `/workspace/orgs/:org_id/confirmation?intent=…`.

  Currently supports a single intent — `destroy` — which tears the
  workspace down: cancels Stripe + destroys the machine + deletes the
  DB row for every brain in the org, then deletes the org row itself
  (cascading memberships, invitation links, join requests).

  This LV stays mounted across the full destroy: on confirm it
  switches into watch mode, subscribes to each brain's PubSub topic +
  the org's topic, and renders a live progress list. When the last
  brain row is gone *and* the org row is gone, it redirects to
  `/workspace`.

  Authorization: admin-only. Anyone else gets bounced to the org
  dashboard with a flash. Anonymous → `/`.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Harnesses, Orgs}
  import GBrainWeb.ConfirmationComponent

  @impl true
  def mount(%{"org_id" => org_id} = params, _session, socket) do
    user = socket.assigns[:current_user]
    intent = params["intent"] || "destroy"

    org =
      case Integer.parse(org_id) do
        {id, ""} -> Orgs.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to manage this org.")
         |> redirect(to: ~p"/")}

      is_nil(org) ->
        {:ok,
         socket
         |> put_flash(:error, "Org not found.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that org.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.admin?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "Only admins can disband this workspace.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}")}

      intent != "destroy" ->
        {:ok,
         socket
         |> put_flash(:error, "Unknown confirmation intent.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/settings")}

      true ->
        harnesses = Harnesses.list_for_org(org)

        {:ok,
         socket
         |> assign(:page_title, "Delete #{org.name}?")
         |> assign(:user, user)
         |> assign(:org, org)
         |> assign(:harnesses, harnesses)
         |> assign(:state, :awaiting)
         |> assign(:progress_items, [])
         |> assign(:confirm_ready?, false)
         |> assign(:confirm_form, build_form(""))}
    end
  end

  @impl true
  def handle_event("validate", %{"confirmation" => params}, socket) do
    typed = params["confirmation_text"] || ""
    %{org: org} = socket.assigns

    {:noreply,
     socket
     |> assign(:confirm_ready?, typed == org.name)
     |> assign(:confirm_form, build_form(typed))}
  end

  @impl true
  def handle_event("confirm", %{"confirmation" => params}, socket) do
    typed = params["confirmation_text"] || ""
    answer = params["answer"]
    %{org: org, user: user, harnesses: harnesses} = socket.assigns

    cond do
      answer != "yes" ->
        {:noreply, redirect(socket, to: ~p"/workspace/orgs/#{org.id}/settings")}

      typed != org.name ->
        {:noreply,
         socket
         |> put_flash(:error, "Type the workspace name exactly to confirm.")
         |> assign(:confirm_form, build_form(typed))}

      true ->
        # Subscribe BEFORE enqueueing so we don't miss the first event.
        :ok = Orgs.subscribe(org)
        Enum.each(harnesses, &Harnesses.subscribe(&1.id))

        {:ok, org, _job} = GBrain.Workers.DeleteOrg.enqueue(org, confirmed_by_user_id: user.id)

        {:noreply,
         socket
         |> assign(:org, org)
         |> assign(:state, :watching)
         |> assign(:progress_items, build_progress(harnesses, org))}
    end
  end

  # ── PubSub handlers ─────────────────────────────────────────────

  @impl true
  def handle_info({:harness_event, :status, _status}, socket) do
    # We don't care which exact status changed — every status change
    # in a destroying brain ends with the row being deleted, which is
    # what the progress list keys off. Re-query and re-derive.
    %{org: org, harnesses: harnesses} = socket.assigns
    {:noreply, refresh_progress(socket, harnesses, Orgs.get(org.id) || org)}
  end

  @impl true
  def handle_info({:harness_event, :log, _}, socket), do: {:noreply, socket}
  def handle_info({:harness_event, :pending, _}, socket), do: {:noreply, socket}
  def handle_info({:harness_event, :message, _}, socket), do: {:noreply, socket}

  @impl true
  def handle_info({:org_event, :status, :deleted}, socket) do
    # Switch to :done. We do NOT auto-redirect — that breaks
    # screen-reader focus, "let me re-read this" patience, and
    # back-button intent. The user clicks the home button when ready.
    {:noreply,
     socket
     |> assign(:state, :done)
     |> assign(:progress_items, mark_all_done(socket.assigns.progress_items))}
  end

  def handle_info({:org_event, :status, _other}, socket) do
    %{org: org, harnesses: harnesses} = socket.assigns
    {:noreply, refresh_progress(socket, harnesses, Orgs.get(org.id) || org)}
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <.confirmation
      heading={heading(@state, @org.name)}
      subject_label="workspace"
      subject_name={@org.name}
      consequences={consequences(@org, @harnesses)}
      tone={:destructive}
      challenge={:type_subject_name}
      confirm_form={@confirm_form}
      confirm_ready?={@confirm_ready?}
      confirm_label={"Delete #{@org.name}"}
      cancel_label="Keep this workspace"
      cancel_path={~p"/workspace/orgs/#{@org.id}/settings"}
      state={@state}
      progress_items={@progress_items}
      progress_heading="Tearing down"
      done_label={"#{@org.name} has been deleted."}
      done_path={~p"/workspace"}
      done_button_label="Back to your workspaces"
    >
      <:body>
        <p :if={@state == :awaiting}>
          You're about to delete <strong>{@org.name}</strong>. This wipes every
          brain in it — chat history, agent memory, and active subscriptions —
          and removes everyone's access. Cannot be undone.
        </p>
        <p :if={@state == :watching}>
          Deleting <strong>{@org.name}</strong>. This stays open until every
          brain is gone and the workspace itself is deleted.
        </p>
      </:body>
    </.confirmation>
    """
  end

  # ── Helpers ─────────────────────────────────────────────────────

  defp heading(:awaiting, name), do: "Delete #{name}?"
  defp heading(:watching, name), do: "Deleting #{name}…"
  defp heading(:done, name), do: "#{name} deleted."

  defp consequences(_org, harnesses) do
    brain_count = length(harnesses)
    brains_phrase = if brain_count == 1, do: "1 brain", else: "#{brain_count} brains"

    [
      "All #{brains_phrase} in this workspace are permanently destroyed — chat history, agent memory, and Stripe subscriptions go with them.",
      "Every member loses access immediately.",
      "Invitation links and pending join requests are deleted.",
      "Cannot be undone — even by support."
    ]
  end

  defp build_progress(harnesses, org) do
    harness_items =
      Enum.map(harnesses, fn harness ->
        %{
          id: {:harness, harness.id},
          label: ~s|Harness "#{harness.name}"|,
          status: :in_progress
        }
      end)

    org_item = %{
      id: {:org, org.id},
      label: "Workspace #{org.name}",
      status: :pending
    }

    harness_items ++ [org_item]
  end

  defp refresh_progress(socket, harnesses, org) do
    remaining_harness_ids =
      harnesses
      |> Enum.map(& &1.id)
      |> Enum.filter(&Harnesses.get/1)
      |> MapSet.new()

    items =
      Enum.map(socket.assigns.progress_items, fn item ->
        case item.id do
          {:harness, id} ->
            if MapSet.member?(remaining_harness_ids, id) do
              %{item | status: :in_progress}
            else
              %{item | status: :done}
            end

          {:org, _} ->
            cond do
              is_nil(org) ->
                %{item | status: :done}

              MapSet.size(remaining_harness_ids) == 0 ->
                %{item | status: :in_progress}

              true ->
                %{item | status: :pending}
            end
        end
      end)

    assign(socket, :progress_items, items)
  end

  defp mark_all_done(items) do
    Enum.map(items, &Map.put(&1, :status, :done))
  end

  defp build_form(typed) do
    Phoenix.HTML.FormData.to_form(
      %{"confirmation_text" => typed, "answer" => "yes"},
      as: :confirmation
    )
  end
end
