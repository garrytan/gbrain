defmodule GBrainWeb.Workspace.AccountIdentityConfirmationLive do
  @moduledoc """
  Confirm disconnecting a Google identity from the current user's
  account.

  Routed at `/workspace/account/identities/:id/confirmation`. The
  identity must belong to the signed-in user; lookup is scoped to
  `current_user.id` so a stray id can't reach someone else's row.

  `:click` challenge — disconnecting is reversible (signing in
  through Google again attaches a fresh identity to the matching
  user-by-email). The "last identity" guard is a safety net in
  `Accounts.remove_oauth_identity/2`; we also pre-check on mount so
  the page can refuse to render when there's only one left.
  """

  use GBrainWeb, :live_view

  alias GBrain.Accounts
  import GBrainWeb.ConfirmationComponent

  @impl true
  def mount(%{"id" => id}, _session, socket) do
    user = socket.assigns[:current_user]

    with %Accounts.User{} <- user,
         {:ok, identity_id} <- parse_id(id),
         %_{} = identity <- safe_get_identity(user.id, identity_id),
         :ok <- check_not_last(user.id) do
      {:ok,
       socket
       |> assign(:page_title, "Disconnect #{identity.email}?")
       |> assign(:user, user)
       |> assign(:identity, identity)
       |> assign(:confirm_ready?, true)
       |> assign(:confirm_form, build_form())}
    else
      nil ->
        {:ok, redirect(socket, to: ~p"/")}

      {:error, :bad_id} ->
        {:ok,
         socket
         |> put_flash(:error, "Identity not found.")
         |> redirect(to: ~p"/workspace/account")}

      {:error, :not_found} ->
        {:ok,
         socket
         |> put_flash(:error, "Identity not found.")
         |> redirect(to: ~p"/workspace/account")}

      {:error, :last_identity} ->
        {:ok,
         socket
         |> put_flash(
           :error,
           "Your last Google account can't be disconnected — you'd have no way to sign back in. Link another first."
         )
         |> redirect(to: ~p"/workspace/account")}
    end
  end

  @impl true
  def handle_event("validate", _params, socket), do: {:noreply, socket}

  @impl true
  def handle_event("confirm", %{"confirmation" => %{"answer" => answer}}, socket) do
    %{user: user, identity: identity} = socket.assigns

    case answer do
      "yes" ->
        case Accounts.remove_oauth_identity(user.id, identity.id) do
          {:ok, removed} ->
            {:noreply,
             socket
             |> put_flash(:info, "Disconnected #{removed.email}.")
             |> redirect(to: ~p"/workspace/account/profile")}

          {:error, :last_identity} ->
            # Race window: another tab disconnected the other identity
            # between our mount-time check and now.
            {:noreply,
             socket
             |> put_flash(
               :error,
               "Your last Google account can't be disconnected. Link another first."
             )
             |> redirect(to: ~p"/workspace/account/profile")}
        end

      _ ->
        {:noreply, redirect(socket, to: ~p"/workspace/account/profile")}
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <.confirmation
      heading={"Disconnect #{@identity.email}?"}
      subject_label="account"
      subject_name={@identity.email}
      consequences={[
        "You can no longer sign in with #{@identity.email}.",
        "Other Google accounts you've linked stay connected.",
        "Your data and orgs are unaffected.",
        "You can reconnect this Google account anytime by linking it again."
      ]}
      tone={:destructive}
      challenge={:click}
      confirm_form={@confirm_form}
      confirm_ready?={@confirm_ready?}
      confirm_label="Disconnect"
      cancel_label="Keep it connected"
      cancel_path={~p"/workspace/account"}
    >
      <:body>
        <p>
          You're about to remove a sign-in identity from this account.
        </p>
      </:body>
    </.confirmation>
    """
  end

  defp parse_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {n, ""} when n > 0 -> {:ok, n}
      _ -> {:error, :bad_id}
    end
  end

  defp parse_id(_), do: {:error, :bad_id}

  # Avoid raising on a foreign id: list and find rather than get!.
  defp safe_get_identity(user_id, identity_id) do
    Accounts.list_oauth_identities(user_id)
    |> Enum.find(&(&1.id == identity_id))
    |> case do
      nil -> {:error, :not_found}
      identity -> identity
    end
  end

  defp check_not_last(user_id) do
    case Accounts.list_oauth_identities(user_id) do
      list when length(list) <= 1 -> {:error, :last_identity}
      _ -> :ok
    end
  end

  defp build_form do
    Phoenix.HTML.FormData.to_form(%{"answer" => "yes"}, as: :confirmation)
  end
end
