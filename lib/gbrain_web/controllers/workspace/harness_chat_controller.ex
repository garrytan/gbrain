defmodule GBrainWeb.Workspace.HarnessChatController do
  @moduledoc """
  Non-LiveView actions on a harness's chats — create + destroy.

  Create is a POST that mints a new chat (no name yet — auto-title
  fires once the user sends their first message) and redirects into
  the live chat view. Destroy is a DELETE invoked after the page-based
  confirmation screen approves it.

  The legacy `/workspace/harnesses/:id/chat` URL also routes here for
  a 301 to the default chat — bookmarks + agent-emitted links still
  resolve cleanly.
  """

  use GBrainWeb, :controller

  alias GBrain.Harnesses
  alias GBrain.Harnesses.Chats
  alias GBrainWeb.Workspace.HarnessAccess

  def create(conn, %{"harness_id" => harness_id}) do
    user = conn.assigns[:current_user]

    case HarnessAccess.authorize(user, harness_id) do
      {:redirect, path, msg} ->
        conn |> put_flash(:error, msg) |> redirect(to: path)

      {:ok, harness, _org} ->
        case Chats.create(harness, %{}) do
          {:ok, chat} ->
            redirect(conn, to: ~p"/workspace/harnesses/#{harness.id}/chats/#{chat.id}")

          {:error, _cs} ->
            conn
            |> put_flash(:error, "Couldn't start a new chat.")
            |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")
        end
    end
  end

  def delete(conn, %{"harness_id" => harness_id, "chat_id" => chat_id}) do
    user = conn.assigns[:current_user]

    case HarnessAccess.authorize(user, harness_id) do
      {:redirect, path, msg} ->
        conn |> put_flash(:error, msg) |> redirect(to: path)

      {:ok, harness, _org} ->
        case Chats.get(harness, chat_id) do
          nil ->
            conn
            |> put_flash(:error, "That chat is already gone.")
            |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")

          chat ->
            _ = Chats.delete(chat)

            conn
            |> put_flash(:info, "Chat deleted.")
            |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats")
        end
    end
  end

  # Legacy /chat URL. 301 to the default chat's URL so bookmarks +
  # agent-emitted links resolve cleanly.
  def legacy_redirect(conn, %{"harness_id" => harness_id}) do
    user = conn.assigns[:current_user]

    case HarnessAccess.authorize(user, harness_id) do
      {:redirect, path, msg} ->
        conn |> put_flash(:error, msg) |> redirect(to: path)

      {:ok, harness, _org} ->
        chat = Chats.default(Harnesses.with_runtime(harness))

        conn
        |> put_status(:moved_permanently)
        |> redirect(to: ~p"/workspace/harnesses/#{harness.id}/chats/#{chat.id}")
    end
  end
end
