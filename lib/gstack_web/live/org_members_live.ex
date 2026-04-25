defmodule GStackWeb.OrgMembersLive do
  @moduledoc """
  Member list for an org. Admins see add/remove controls; members see
  the list only. V1 invite is by email of an existing user — full
  invite-with-token flow can come later.
  """

  use GStackWeb, :live_view

  alias GStack.{Accounts, Orgs}

  @impl true
  def mount(%{"org_slug" => slug}, _session, socket) do
    user = socket.assigns[:current_user]

    case user && Orgs.get_by_slug(slug) do
      nil ->
        {:ok,
         socket
         |> put_flash(:error, "Org not found.")
         |> redirect(to: ~p"/")}

      org ->
        if Orgs.member?(org, user) do
          {:ok,
           socket
           |> assign(:page_title, "#{org.name} — members")
           |> assign(:org, org)
           |> assign(:current_membership, Orgs.membership(org, user))
           |> assign(:members, Orgs.list_members(org))
           |> assign(:invite_email, "")
           |> assign(:invite_error, nil)}
        else
          {:ok,
           socket
           |> put_flash(:error, "You don't have access to that org.")
           |> redirect(to: ~p"/")}
        end
    end
  end

  @impl true
  def handle_event("update_email", %{"email" => email}, socket) do
    {:noreply, assign(socket, invite_email: email, invite_error: nil)}
  end

  @impl true
  def handle_event("invite", %{"email" => email}, socket) do
    org = socket.assigns.org

    cond do
      not admin?(socket.assigns) ->
        {:noreply, assign(socket, :invite_error, "Only admins can add members.")}

      String.trim(email) == "" ->
        {:noreply, assign(socket, :invite_error, "Email required.")}

      true ->
        case Accounts.get_user_by_email(String.trim(email)) do
          nil ->
            {:noreply,
             assign(socket,
               invite_error:
                 "No user with that email yet. They'll need to sign in once via Google before you can add them."
             )}

          user ->
            case Orgs.add_member(org, user) do
              {:ok, _membership} ->
                {:noreply,
                 socket
                 |> assign(:members, Orgs.list_members(org))
                 |> assign(:invite_email, "")
                 |> assign(:invite_error, nil)
                 |> put_flash(:info, "Added #{user.email}.")}

              {:error, changeset} ->
                {:noreply, assign(socket, :invite_error, format_changeset(changeset))}
            end
        end
    end
  end

  @impl true
  def handle_event("remove", %{"user_id" => user_id_str}, socket) do
    org = socket.assigns.org
    user_id = String.to_integer(user_id_str)

    if not admin?(socket.assigns) do
      {:noreply, put_flash(socket, :error, "Only admins can remove members.")}
    else
      case Accounts.get_user(user_id) do
        nil ->
          {:noreply, socket}

        user ->
          case Orgs.remove_member(org, user) do
            :ok ->
              {:noreply,
               socket
               |> assign(:members, Orgs.list_members(org))
               |> put_flash(:info, "Removed #{user.email}.")}

            {:error, reason} ->
              {:noreply, put_flash(socket, :error, humanize_error(reason))}
          end
      end
    end
  end

  @impl true
  def handle_event("set_role", %{"user_id" => user_id_str, "role" => role}, socket) do
    org = socket.assigns.org
    user_id = String.to_integer(user_id_str)

    if not admin?(socket.assigns) do
      {:noreply, put_flash(socket, :error, "Only admins can change roles.")}
    else
      role_atom = String.to_existing_atom(role)

      case Accounts.get_user(user_id) do
        nil ->
          {:noreply, socket}

        user ->
          case Orgs.set_role(org, user, role_atom) do
            {:ok, _} ->
              {:noreply, assign(socket, :members, Orgs.list_members(org))}

            {:error, reason} ->
              {:noreply, put_flash(socket, :error, humanize_error(reason))}
          end
      end
    end
  end

  defp admin?(%{current_membership: %{role: :admin}}), do: true
  defp admin?(_), do: false

  defp humanize_error(:cannot_remove_payor),
    do: "Can't remove the payor. Reassign billing first."

  defp humanize_error(:cannot_remove_last_admin),
    do: "Can't remove the last admin."

  defp humanize_error(:cannot_demote_last_admin),
    do: "Can't demote the last admin."

  defp humanize_error(:not_a_member), do: "Not a member."
  defp humanize_error(other), do: inspect(other)

  defp format_changeset(%Ecto.Changeset{errors: errors}) do
    errors
    |> Enum.map(fn {field, {msg, _}} -> "#{field} #{msg}" end)
    |> Enum.join("; ")
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <header class="max-w-3xl mx-auto w-full px-6 pt-8 flex items-center justify-between">
        <hgroup>
          <p class="text-sm text-base-content/60">{@org.name}</p>
          <h1 class="display text-3xl tracking-tight">Members</h1>
        </hgroup>
        <.link
          navigate={~p"/orgs/#{@org.slug}"}
          class="text-sm opacity-60 hover:opacity-100"
        >
          ← Back to org
        </.link>
      </header>

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16 space-y-10">
        <section :if={admin?(assigns)}>
          <h2 class="display text-lg mb-3">Add a member</h2>
          <form phx-submit="invite" phx-change="update_email" class="flex gap-3">
            <input
              type="email"
              name="email"
              value={@invite_email}
              placeholder="teammate@example.com"
              class="input input-bordered flex-1"
              required
            />
            <button type="submit" class="btn btn-primary rounded-full px-6">
              Add
            </button>
          </form>
          <p :if={@invite_error} class="mt-2 text-sm text-error">{@invite_error}</p>
          <p class="mt-2 text-xs text-base-content/50">
            They need to have signed in once with Google so we have a user record for them.
          </p>
        </section>

        <section>
          <h2 class="display text-lg mb-3">{length(@members)} member{plural(@members)}</h2>
          <ul class="space-y-2">
            <li
              :for={m <- @members}
              class="flex items-center justify-between border border-base-content/10 rounded-lg px-4 py-3"
            >
              <div class="flex-1">
                <p class="display">{m.user.name || m.user.email}</p>
                <p class="text-sm text-base-content/50">{m.user.email}</p>
              </div>

              <div class="flex items-center gap-3">
                <%= if admin?(assigns) do %>
                  <form phx-change="set_role" class="text-sm">
                    <input type="hidden" name="user_id" value={m.user_id} />
                    <select name="role" class="select select-sm select-bordered">
                      <option value="admin" selected={m.role == :admin}>admin</option>
                      <option value="member" selected={m.role == :member}>member</option>
                    </select>
                  </form>
                <% else %>
                  <span class="text-sm text-base-content/50">{m.role}</span>
                <% end %>
                <span :if={m.user_id == @org.payor_user_id} class="text-xs text-base-content/40">
                  payor
                </span>
                <button
                  :if={admin?(assigns) and m.user_id != @org.payor_user_id}
                  phx-click="remove"
                  phx-value-user_id={m.user_id}
                  data-confirm={"Remove #{m.user.email}?"}
                  class="btn btn-ghost btn-sm"
                >
                  remove
                </button>
              </div>
            </li>
          </ul>
        </section>
      </main>
    </div>
    """
  end

  defp plural([_]), do: ""
  defp plural(_), do: "s"
end
