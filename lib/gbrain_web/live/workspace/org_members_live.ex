defmodule GBrainWeb.Workspace.OrgMembersLive do
  @moduledoc """
  Members detail page for an org. Lists every member; admins also see
  per-row Remove buttons (with confirmation) and a top-of-page "Invite
  people" CTA that links to the invitations page where the link lives.

  Authorization for `Orgs.remove_member/2` lives in the context
  function (returns `{:cannot_remove_payor, :cannot_remove_last_admin,
  :not_a_member}` for the cases we care about). This LV maps those to
  flashes; it does not duplicate the rule.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Accounts, Orgs}
  alias GBrainWeb.Workspace.Layout

  @impl true
  def mount(%{"org_id" => org_id}, _session, socket) do
    user = socket.assigns[:current_user]

    org =
      case Integer.parse(org_id) do
        {id, ""} -> Orgs.get(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to view this org.")
         |> redirect(to: ~p"/")}

      is_nil(org) ->
        {:ok,
         socket
         |> put_flash(:error, "Org not found.")
         |> redirect(to: ~p"/")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that org.")
         |> redirect(to: ~p"/")}

      true ->
        {:ok, assign_state(socket, org, user)}
    end
  end

  @impl true
  def handle_event("remove-member", %{"user_id" => user_id_str}, socket) do
    %{org: org, user: actor} = socket.assigns

    cond do
      not Orgs.admin?(org, actor) ->
        {:noreply, put_flash(socket, :error, "Admins only.")}

      true ->
        with {:ok, target_id} <- parse_id(user_id_str),
             %Accounts.User{} = target <- Accounts.get_user(target_id) do
          case Orgs.remove_member(org, target) do
            :ok ->
              {:noreply,
               socket
               |> assign_state(org, actor)
               |> put_flash(:info, "Removed #{target.name || target.email}.")}

            {:error, :cannot_remove_payor} ->
              {:noreply,
               put_flash(
                 socket,
                 :error,
                 "Can't remove the workspace's payor. Reassign billing first."
               )}

            {:error, :cannot_remove_last_admin} ->
              {:noreply, put_flash(socket, :error, "Can't remove the only admin.")}

            {:error, :not_a_member} ->
              {:noreply, put_flash(socket, :error, "That person isn't in this workspace.")}
          end
        else
          _ -> {:noreply, put_flash(socket, :error, "Couldn't find that person.")}
        end
    end
  end

  defp parse_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {n, ""} when n > 0 -> {:ok, n}
      _ -> :error
    end
  end

  defp parse_id(_), do: :error

  defp assign_state(socket, org, user) do
    socket
    |> assign(:page_title, "Members — #{org.name}")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:is_admin, Orgs.admin?(org, user))
    |> assign(:members, Orgs.list_members(org))
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header current_user={@user} current_org={@org} />

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">
          <.link navigate={~p"/workspace/orgs/#{@org.id}"} class="hover:text-base-content/80">
            {@org.name}
          </.link>
        </p>
        <div class="flex items-baseline justify-between gap-6 mt-1">
          <h1 class="display text-4xl tracking-tight">Members</h1>
          <.link
            :if={@is_admin}
            navigate={~p"/workspace/orgs/#{@org.id}/invitations"}
            class="btn btn-primary rounded-full px-5"
          >
            Invite people
          </.link>
        </div>

        <ul class="mt-10 divide-y divide-base-content/5 border-y border-base-content/5">
          <li :for={m <- @members} class="flex items-center gap-4 py-4">
            <div class="shrink-0 w-9 h-9 rounded-full bg-base-200 text-base-content/70 flex items-center justify-center text-sm">
              {String.first(m.user.name || m.user.email)}
            </div>
            <div class="flex-1 min-w-0">
              <p class="display truncate">{m.user.name || m.user.email}</p>
              <p :if={m.user.name} class="text-sm text-base-content/55 truncate">
                {m.user.email}
              </p>
            </div>
            <span class="text-[10px] uppercase tracking-wider text-base-content/55">
              {m.role}
            </span>
            <button
              :if={@is_admin and removable?(@org, m)}
              type="button"
              phx-click="remove-member"
              phx-value-user_id={m.user.id}
              data-confirm={"Remove #{m.user.name || m.user.email} from this workspace?"}
              class="text-xs text-base-content/45 hover:text-error transition-colors"
            >
              Remove
            </button>
          </li>
        </ul>
      </main>
    </div>
    """
  end

  # The payor user can't be removed without reassigning billing first;
  # don't render the Remove button in that case rather than letting the
  # user click and get an error. The "last admin" rule is harder to
  # surface up-front (it's a count), so that one stays as a flash from
  # the context.
  defp removable?(org, membership) do
    org.payor_user_id != membership.user.id
  end
end
