defmodule GBrainWeb.Workspace.HarnessChatConfirmationLive do
  @moduledoc """
  Confirm deletion of a single chat thread inside a harness.

  Routed at `/workspace/harnesses/:harness_id/chats/:chat_id/confirmation`.
  `:click` challenge — chat deletion is destructive (drops messages
  + the OpenClaw transcript on the tenant volume) but small-scope
  compared to destroying a whole harness, so a typed-name guard
  would be overkill.

  On `answer=yes` the DELETE controller action runs, then redirects
  to `/chats` which lands on the new default thread.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Chats
  alias GBrainWeb.Workspace.HarnessAccess
  import GBrainWeb.ConfirmationComponent

  @impl true
  def mount(%{"harness_id" => harness_id, "chat_id" => chat_id}, _session, socket) do
    user = socket.assigns[:current_user]

    with {:ok, harness, _org} <- HarnessAccess.authorize(user, harness_id),
         harness = Harnesses.with_runtime(harness),
         %_{} = chat <- Chats.get(harness, chat_id) do
      {:ok,
       socket
       |> assign(:page_title, "Delete chat?")
       |> assign(:user, user)
       |> assign(:harness, harness)
       |> assign(:chat, chat)
       |> assign(:confirm_ready?, true)
       |> assign(:confirm_form, build_form())}
    else
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      nil ->
        {:ok,
         socket
         |> put_flash(:error, "That chat is already gone.")
         |> redirect(to: ~p"/workspace/harnesses/#{harness_id}/chats")}
    end
  end

  @impl true
  def handle_event("validate", _params, socket), do: {:noreply, socket}

  @impl true
  def handle_event("confirm", %{"confirmation" => %{"answer" => answer}}, socket) do
    %{harness: harness, chat: chat} = socket.assigns
    chats_path = ~p"/workspace/harnesses/#{harness.id}/chats"

    case answer do
      "yes" ->
        _ = Chats.delete(chat)

        {:noreply,
         socket
         |> put_flash(:info, "Chat deleted.")
         |> redirect(to: chats_path)}

      _ ->
        {:noreply, redirect(socket, to: chats_path)}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.confirmation
      heading={"Delete #{display_name(@chat)}?"}
      subject_label="chat"
      subject_name={display_name(@chat)}
      consequences={[
        "All messages in this thread are erased on our side.",
        "The agent's transcript for this thread is removed from the harness volume.",
        "Other chats in this harness are unaffected."
      ]}
      tone={:destructive}
      challenge={:click}
      confirm_form={@confirm_form}
      confirm_ready?={@confirm_ready?}
      confirm_label="Delete chat"
      cancel_label="Keep it"
      cancel_path={~p"/workspace/harnesses/#{@harness.id}/chats/#{@chat.id}"}
    >
      <:body>
        <p>You're about to delete a chat thread from this agent.</p>
      </:body>
    </.confirmation>
    """
  end

  defp display_name(%{name: name}) when is_binary(name) and name != "", do: name
  defp display_name(_), do: "this chat"

  defp build_form do
    Phoenix.HTML.FormData.to_form(%{"answer" => "yes"}, as: :confirmation)
  end
end
