defmodule GBrainWeb.Workspace.OrgInvitationsLive do
  @moduledoc """
  Invitations detail page for an org. Two concerns, one page:

    * **Invite links** — admin can create as many as they want, label
      each one (optional), and disable individual ones. Disabled links
      keep their row in the table for the audit trail.
    * **Pending requests** — the inbox of people who followed a link,
      signed in, and asked to join. Approve creates the membership;
      deny is recorded for audit.

  Both halves are admin-only. Non-admin members get redirected back
  to the org overview — the overview is where they can read and copy
  the active links.

  Authorization is enforced inside the Orgs context. This LV maps
  `{:error, :unauthorized}` to a flash and re-renders.
  """

  use GBrainWeb, :live_view

  alias GBrain.Orgs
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

      not Orgs.admin?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "Only admins can manage invitations.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}")}

      true ->
        {:ok, assign_state(socket, org, user)}
    end
  end

  @impl true
  def handle_event("create-invite-link", params, socket) do
    %{org: org, user: user} = socket.assigns
    label = params["label"] |> to_string() |> String.trim()
    attrs = if label == "", do: %{}, else: %{"label" => label}

    case Orgs.create_invite_link(org, user, attrs) do
      {:ok, _link} ->
        {:noreply,
         socket
         |> assign_state(org, user)
         |> put_flash(:info, "Created a new invite link.")}

      {:error, :unauthorized} ->
        {:noreply, put_flash(socket, :error, "Admins only.")}

      {:error, _changeset} ->
        {:noreply, put_flash(socket, :error, "Couldn't create that link.")}
    end
  end

  def handle_event("disable-invite-link", %{"id" => id}, socket) do
    %{org: org, user: user} = socket.assigns

    with {:ok, link_id} <- parse_id(id),
         %{org_id: oid} = link when oid == org.id <- Orgs.get_invite_link(link_id) do
      case Orgs.disable_invite_link(link, user) do
        {:ok, _} ->
          {:noreply, assign_state(socket, org, user)}

        {:error, :unauthorized} ->
          {:noreply, put_flash(socket, :error, "Admins only.")}

        {:error, :already_disabled} ->
          {:noreply, assign_state(socket, org, user)}

        {:error, _} ->
          {:noreply, put_flash(socket, :error, "Couldn't disable that link.")}
      end
    else
      _ -> {:noreply, put_flash(socket, :error, "Link not found.")}
    end
  end

  def handle_event("enable-invite-link", %{"id" => id}, socket) do
    %{org: org, user: user} = socket.assigns

    with {:ok, link_id} <- parse_id(id),
         %{org_id: oid} = link when oid == org.id <- Orgs.get_invite_link(link_id) do
      case Orgs.enable_invite_link(link, user) do
        {:ok, _} ->
          {:noreply, assign_state(socket, org, user)}

        {:error, :unauthorized} ->
          {:noreply, put_flash(socket, :error, "Admins only.")}

        {:error, :not_disabled} ->
          {:noreply, assign_state(socket, org, user)}

        {:error, _} ->
          {:noreply, put_flash(socket, :error, "Couldn't re-enable that link.")}
      end
    else
      _ -> {:noreply, put_flash(socket, :error, "Link not found.")}
    end
  end

  def handle_event("approve-request", %{"id" => id}, socket) do
    %{org: org, user: user} = socket.assigns

    with {:ok, request_id} <- parse_id(id),
         %{org_id: oid} = req when oid == org.id <- Orgs.get_join_request(request_id) do
      case Orgs.approve_join_request(req, user) do
        {:ok, _} ->
          {:noreply,
           socket
           |> assign_state(org, user)
           |> put_flash(:info, "Approved #{req.user.email}.")}

        {:error, :unauthorized} ->
          {:noreply, put_flash(socket, :error, "Admins only.")}

        {:error, _} ->
          {:noreply, put_flash(socket, :error, "Couldn't approve that request.")}
      end
    else
      _ -> {:noreply, put_flash(socket, :error, "Request not found.")}
    end
  end

  def handle_event("deny-request", %{"id" => id}, socket) do
    %{org: org, user: user} = socket.assigns

    with {:ok, request_id} <- parse_id(id),
         %{org_id: oid} = req when oid == org.id <- Orgs.get_join_request(request_id) do
      case Orgs.deny_join_request(req, user) do
        {:ok, _} ->
          {:noreply,
           socket
           |> assign_state(org, user)
           |> put_flash(:info, "Denied request from #{req.user.email}.")}

        {:error, :unauthorized} ->
          {:noreply, put_flash(socket, :error, "Admins only.")}

        {:error, _} ->
          {:noreply, put_flash(socket, :error, "Couldn't deny that request.")}
      end
    else
      _ -> {:noreply, put_flash(socket, :error, "Request not found.")}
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
    |> assign(:page_title, "Invitations — #{org.name}")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:invite_links, Orgs.list_invite_links(org))
    |> assign(:pending_requests, Orgs.list_pending_requests(org))
  end

  defp link_url(%{token: token}), do: GBrainWeb.Endpoint.url() <> "/workspace/join/#{token}"

  defp link_active?(link), do: GBrain.Orgs.InviteLink.active?(link)

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={true}
      />

      <main class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">
          <.link navigate={~p"/workspace/orgs/#{@org.id}"} class="hover:text-base-content/80">
            {@org.name}
          </.link>
        </p>
        <h1 class="display text-4xl tracking-tight mt-1">Invitations</h1>

        <%!-- Empty state — bigger, more inviting. Explains the model + offers the first create. --%>
        <section
          :if={@invite_links == []}
          class="mt-10 rounded-2xl border border-base-content/10 p-8"
        >
          <p class="display text-2xl">Create your first invite link</p>
          <p class="mt-3 text-sm text-base-content/65 max-w-prose">
            Share the link with anyone you want in this workspace. They sign
            in with Google and ask to join — you approve from this page. Each
            link is good for 30 days, and you can disable it any time.
          </p>

          <form phx-submit="create-invite-link" class="mt-6 flex items-stretch gap-2">
            <input
              type="text"
              name="label"
              placeholder="Label (e.g. Garry's team)"
              maxlength="80"
              class="flex-1 px-3 py-2 rounded-md bg-base-200/60 border border-base-content/10 text-sm placeholder:text-base-content/40"
            />
            <button type="submit" class="btn btn-primary rounded-full px-5">
              Create link
            </button>
          </form>
        </section>

        <%!-- Existing links — list first, then a row-sized "add another" affordance below. --%>
        <section :if={@invite_links != []} class="mt-10">
          <p class="display text-lg">Links</p>
          <ul class="mt-4 divide-y divide-base-content/5 border-y border-base-content/5">
            <li
              :for={link <- @invite_links}
              class={[
                "py-4",
                if(link_active?(link), do: "", else: "opacity-60")
              ]}
            >
              <div class="flex items-baseline gap-3">
                <p class="display flex-1 truncate">
                  {link.label || "Untitled link"}
                </p>

                <%!-- Toggle: Active flips to Disabled and vice-versa. Expired links can't toggle. --%>
                <button
                  :if={link_active?(link)}
                  type="button"
                  phx-click="disable-invite-link"
                  phx-value-id={link.id}
                  title="Click to disable this link"
                  class="group inline-flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-success/80 hover:text-base-content/55 transition-colors"
                >
                  <span class="w-1.5 h-1.5 rounded-full bg-success/80 group-hover:bg-base-content/40 transition-colors">
                  </span>
                  <span>Active</span>
                </button>
                <button
                  :if={not link_active?(link) and link.disabled_at}
                  type="button"
                  phx-click="enable-invite-link"
                  phx-value-id={link.id}
                  title="Click to re-enable this link"
                  class="group inline-flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-base-content/55 hover:text-success transition-colors"
                >
                  <span class="w-1.5 h-1.5 rounded-full bg-base-content/40 group-hover:bg-success transition-colors">
                  </span>
                  <span>Disabled</span>
                </button>
                <span
                  :if={not link_active?(link) and is_nil(link.disabled_at)}
                  class="inline-flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-base-content/55"
                >
                  <span class="w-1.5 h-1.5 rounded-full bg-base-content/40"></span>
                  <span>Expired</span>
                </span>
              </div>

              <div class="mt-2 flex items-stretch gap-2">
                <input
                  type="text"
                  value={link_url(link)}
                  readonly
                  onfocus="this.select()"
                  class="flex-1 px-3 py-1.5 rounded-md bg-base-200/60 border border-base-content/10 font-mono text-xs text-base-content/80"
                />
                <button
                  type="button"
                  onclick="const i=this.previousElementSibling;navigator.clipboard.writeText(i.value);const t=this;const o=t.textContent;t.textContent='Copied';setTimeout(()=>{t.textContent=o},1500)"
                  class="text-xs text-base-content/70 hover:text-base-content border border-base-content/15 hover:border-base-content/40 rounded-md px-3 transition-colors"
                >
                  Copy
                </button>
              </div>

              <p class="mt-2 text-[11px] text-base-content/45">
                Created {Calendar.strftime(link.inserted_at, "%b %-d, %Y")}
                <%= if link.expires_at do %>
                  · expires {Calendar.strftime(link.expires_at, "%b %-d, %Y")}
                <% end %>
                <%= if link.disabled_at do %>
                  · last disabled {Calendar.strftime(link.disabled_at, "%b %-d, %Y")}
                <% end %>
              </p>
            </li>
          </ul>

          <%!-- Add-another: sized to match a row, dashed border to read as an affordance, not a card. --%>
          <form
            phx-submit="create-invite-link"
            class="mt-3 flex items-stretch gap-2 px-3 py-3 rounded-lg border border-dashed border-base-content/15 hover:border-base-content/30 transition-colors"
          >
            <input
              type="text"
              name="label"
              placeholder="Add another link — label (optional)"
              maxlength="80"
              class="flex-1 px-3 py-2 rounded-md bg-base-200/60 border border-base-content/10 text-sm placeholder:text-base-content/40"
            />
            <button type="submit" class="btn btn-primary btn-sm rounded-full px-4">
              Create link
            </button>
          </form>

          <p class="mt-3 text-xs text-base-content/45">
            Each link is good for 30 days. Disable a link to stop new
            requests through it; the link's row stays for audit.
          </p>
        </section>

        <section class="mt-12">
          <p class="display text-lg">Pending requests</p>

          <p :if={@pending_requests == []} class="mt-4 text-sm text-base-content/55">
            No requests right now.
          </p>

          <ul
            :if={@pending_requests != []}
            class="mt-4 divide-y divide-base-content/5 border-y border-base-content/5"
          >
            <li :for={req <- @pending_requests} class="flex items-center gap-4 py-4">
              <div class="shrink-0 w-9 h-9 rounded-full bg-base-200 text-base-content/70 flex items-center justify-center text-sm">
                {String.first(req.user.name || req.user.email)}
              </div>
              <div class="flex-1 min-w-0">
                <p class="display truncate">{req.user.name || req.user.email}</p>
                <p :if={req.user.name} class="text-sm text-base-content/55 truncate">
                  {req.user.email}
                </p>
                <p class="text-[11px] text-base-content/45 mt-0.5">
                  Requested {Calendar.strftime(req.inserted_at, "%b %-d, %Y")}
                </p>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  phx-click="approve-request"
                  phx-value-id={req.id}
                  class="btn btn-primary btn-sm rounded-full px-4"
                >
                  Approve
                </button>
                <button
                  type="button"
                  phx-click="deny-request"
                  phx-value-id={req.id}
                  class="text-xs text-base-content/45 hover:text-base-content px-3"
                >
                  Deny
                </button>
              </div>
            </li>
          </ul>
        </section>
      </main>
    </div>
    """
  end
end
