defmodule GBrainWeb.Workspace.OrgMembersLive do
  @moduledoc """
  The org's people-management page. Three resources, one URL:

    * **Members** (everyone sees) — current roster, with admins seeing
      per-row Remove buttons (page-based confirmation).
    * **Invitation links** (admin-only) — only active links render here, as
      a flat list of URLs to copy. Creation goes through the wizard;
      disabled/expired links live on a per-link settings page (TK).
    * **Pending requests** (admin-only) — the inbox of people who
      followed a link, signed in, and asked to join. Approve creates
      the membership; deny is recorded.

  Authorization for every mutation lives inside `Orgs.*` context
  functions (returns `{:error, :unauthorized}` for non-admins). This
  LV maps those to flashes; it does not duplicate the rule.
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

      true ->
        {:ok, assign_state(socket, org, user)}
    end
  end

  defp assign_state(socket, org, user) do
    is_admin = Orgs.admin?(org, user)

    socket
    |> assign(:page_title, "Team — #{org.name}")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:is_admin, is_admin)
    |> assign(:members, Orgs.list_members(org))
    |> assign(:invite_links, if(is_admin, do: Orgs.list_active_invite_links(org), else: []))
    |> assign(:pending_requests, if(is_admin, do: Orgs.list_pending_requests(org), else: []))
  end

  # ── Join-request events ────────────────────────────────────────

  @impl true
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

  defp link_url(%{token: token}), do: GBrainWeb.Endpoint.url() <> "/workspace/join/#{token}"

  # The secondary line under each member's name. If they have a name,
  # we get "Admin · brad@example.com"; without a name the email is
  # already the primary identifier on the line above, so just the
  # role here. Capitalize for prose, not all-caps.
  defp member_meta(%{user: %{name: nil}, role: role}),
    do: role |> to_string() |> String.capitalize()

  defp member_meta(%{user: %{email: email}, role: role}),
    do: "#{role |> to_string() |> String.capitalize()} · #{email}"

  # The payor user can't be removed without reassigning billing first;
  # don't render the Remove button in that case rather than letting the
  # user click and get an error. The "last admin" rule is harder to
  # surface up-front (it's a count), so that one stays as a flash from
  # the context.
  defp removable?(org, membership) do
    org.payor_user_id != membership.user.id
  end

  # ── Render ─────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={@is_admin}
      />

      <main class="flex-1 max-w-5xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">
          <.link navigate={~p"/workspace/orgs/#{@org.id}"} class="hover:text-base-content/80">
            {@org.name}
          </.link>
        </p>
        <h1 class="display text-4xl tracking-tight mt-1">Team</h1>

        <%!--
          Pending requests sit above the member list so admins notice
          new asks immediately. Hidden when there's nothing to act on.
        --%>
        <section :if={@is_admin and @pending_requests != []} class="mt-10">
          <p class="display text-lg">Pending requests</p>
          <ul class="mt-4 divide-y divide-base-content/5 border-y border-base-content/5">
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

        <section class="mt-10">
          <p class="display text-lg">Members</p>
          <ul class="mt-4 divide-y divide-base-content/5 border-y border-base-content/5">
            <li :for={m <- @members} class="flex items-center gap-4 py-4">
              <div class="shrink-0 w-9 h-9 rounded-full bg-base-200 text-base-content/70 flex items-center justify-center text-sm">
                {String.first(m.user.name || m.user.email)}
              </div>
              <div class="flex-1 min-w-0">
                <p class="display truncate">{m.user.name || m.user.email}</p>
                <p class="text-sm text-base-content/55 truncate">{member_meta(m)}</p>
              </div>
              <.link
                :if={@is_admin and removable?(@org, m)}
                navigate={~p"/workspace/orgs/#{@org.id}/members/#{m.user.id}/confirmation"}
                class="text-sm text-base-content/55 hover:text-error transition-colors"
              >
                Remove
              </.link>
            </li>
          </ul>
        </section>

        <%!--
          Invitation links — admin-only. Each link is its own block
          headed by its name; no group wrapper, since most teams have
          one link and a section header on top of one item is noise.
          The empty state has its own pitch — "set up a link to invite
          your team" — so first-time admins know what this is for.
        --%>
        <section :if={@is_admin} class="mt-12 space-y-10">
          <%= if @invite_links == [] do %>
            <div>
              <h2 class="display text-lg">Invite teammates</h2>
              <p class="mt-2 text-sm text-base-content/70 max-w-prose">
                Create an invitation link to share with your team.
                Anyone with the link can sign in and ask to join —
                or skip the wait if their email matches a domain
                you choose.
              </p>
              <p class="mt-4">
                <.link
                  navigate={~p"/workspace/orgs/#{@org.id}/members/invite-links/new"}
                  class="text-base-content hover:text-base-content underline underline-offset-4 decoration-base-content/40 hover:decoration-base-content"
                >
                  Set up an invitation link →
                </.link>
              </p>
            </div>
          <% else %>
            <article :for={link <- @invite_links}>
              <h2 class="display text-lg">
                {link.label || Orgs.default_invite_link_label()}
              </h2>
              <div class="mt-3 flex items-stretch gap-2">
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
                  class="text-sm text-base-content/70 hover:text-base-content border border-base-content/15 hover:border-base-content/40 rounded-md px-3 transition-colors"
                >
                  Copy
                </button>
              </div>

              <p class="mt-2 text-sm text-base-content/65">
                <span :if={link.auto_approve_domain}>
                  Auto-approves @{link.auto_approve_domain} ·
                </span>
                <span :if={is_nil(link.auto_approve_domain)}>
                  Each request needs admin approval ·
                </span>
                Created {Calendar.strftime(link.inserted_at, "%b %-d, %Y")}
                <%= if link.expires_at do %>
                  · expires {Calendar.strftime(link.expires_at, "%b %-d, %Y")}
                <% end %>
                ·
                <.link
                  navigate={~p"/workspace/orgs/#{@org.id}/members/invite-links/#{link.id}/edit"}
                  class="text-base-content/80 hover:text-base-content underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70"
                >
                  Edit
                </.link>
              </p>
            </article>

            <p>
              <.link
                navigate={~p"/workspace/orgs/#{@org.id}/members/invite-links/new"}
                class="text-base-content/70 hover:text-base-content underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70"
              >
                + New invitation link
              </.link>
            </p>
          <% end %>
        </section>
      </main>
    </div>
    """
  end
end
