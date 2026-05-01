defmodule GBrainWeb.Workspace.InviteLinkEditLive do
  @moduledoc """
  Edit screen for a single invite link at
  `/workspace/orgs/:org_id/members/invite-links/:id/edit`.

  Shows the link's URL (with copy-to-clipboard), its approval mode
  (read-only — append-only by design; admins create a new link to
  change auto-approval rules), and audit context: who created it,
  expiration, current state. Two write actions:

    * **Save** — updates the label only.
    * **Disable / Re-enable** — toggles `disabled_at`. One-click,
      no confirmation page; the action is recoverable (re-enable
      reverses it without losing the token).

  Admin-only. The mount cross-checks the link belongs to the org
  in the URL — visiting `/orgs/A/members/invite-links/<link-from-B>/edit`
  redirects, so a leaked id can't be used to manage a stranger's
  link.
  """

  use GBrainWeb, :live_view

  alias GBrain.Orgs
  alias GBrainWeb.Workspace.Layout

  @impl true
  def mount(%{"org_id" => org_id, "id" => link_id}, _session, socket) do
    user = socket.assigns[:current_user]

    org =
      case Integer.parse(org_id) do
        {id, ""} -> Orgs.get(id)
        _ -> nil
      end

    link =
      case Integer.parse(link_id) do
        {id, ""} -> Orgs.get_invite_link(id)
        _ -> nil
      end

    cond do
      is_nil(user) ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to manage invite links.")
         |> redirect(to: ~p"/")}

      is_nil(org) ->
        {:ok,
         socket
         |> put_flash(:error, "Workspace not found.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that workspace.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.admin?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "Only admins can manage invite links.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/members")}

      is_nil(link) or link.org_id != org.id ->
        {:ok,
         socket
         |> put_flash(:error, "Invite link not found.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/members")}

      true ->
        {:ok, assign_state(socket, org, user, link)}
    end
  end

  defp assign_state(socket, org, user, link) do
    socket
    |> assign(:page_title, "Invite link — #{org.name}")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:link, link)
    |> assign(:label, link.label || "")
    |> assign(:errors, %{})
  end

  @impl true
  def handle_event("validate", %{"invite" => %{"label" => label}}, socket) do
    {:noreply, socket |> assign(:label, label) |> assign(:errors, %{})}
  end

  @impl true
  def handle_event("save", %{"invite" => %{"label" => label}}, socket) do
    %{link: link, user: user, org: org} = socket.assigns
    label = label |> to_string() |> String.trim()
    attrs = %{"label" => if(label == "", do: nil, else: label)}

    case Orgs.update_invite_link(link, user, attrs) do
      {:ok, updated} ->
        {:noreply,
         socket
         |> assign(:link, updated)
         |> assign(:label, updated.label || "")
         |> put_flash(:info, "Saved.")}

      {:error, :unauthorized} ->
        {:noreply,
         socket
         |> put_flash(:error, "Admins only.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/members")}

      {:error, %Ecto.Changeset{} = cs} ->
        errors = Map.new(cs.errors, fn {field, {msg, _}} -> {field, msg} end)
        {:noreply, socket |> assign(:errors, errors)}
    end
  end

  @impl true
  def handle_event("disable", _params, socket) do
    %{link: link, user: user} = socket.assigns

    case Orgs.disable_invite_link(link, user) do
      {:ok, updated} ->
        {:noreply, socket |> assign(:link, updated) |> put_flash(:info, "Link disabled.")}

      {:error, :already_disabled} ->
        {:noreply, socket}

      {:error, _} ->
        {:noreply, put_flash(socket, :error, "Couldn't disable that link.")}
    end
  end

  @impl true
  def handle_event("enable", _params, socket) do
    %{link: link, user: user} = socket.assigns

    case Orgs.enable_invite_link(link, user) do
      {:ok, updated} ->
        {:noreply, socket |> assign(:link, updated) |> put_flash(:info, "Link re-enabled.")}

      {:error, :not_disabled} ->
        {:noreply, socket}

      {:error, _} ->
        {:noreply, put_flash(socket, :error, "Couldn't re-enable that link.")}
    end
  end

  defp link_url(%{token: token}),
    do: GBrainWeb.Endpoint.url() <> "/workspace/join/#{token}"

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

      <main class="flex-1 max-w-2xl mx-auto w-full px-6 pt-12 pb-16">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60">
          <.link
            navigate={~p"/workspace/orgs/#{@org.id}/members"}
            class="hover:text-base-content/80"
          >
            {@org.name} · Team
          </.link>
        </p>
        <h1 class="display text-4xl tracking-tight mt-1">Invite link</h1>

        <section class="mt-10">
          <p class="text-sm text-base-content/70">URL</p>
          <div class="mt-2 flex items-stretch gap-2">
            <input
              type="text"
              value={link_url(@link)}
              readonly
              onfocus="this.select()"
              class="flex-1 px-3 py-2 rounded-md bg-base-200/60 border border-base-content/10 font-mono text-xs text-base-content/80"
            />
            <button
              type="button"
              onclick="const i=this.previousElementSibling;navigator.clipboard.writeText(i.value);const t=this;const o=t.textContent;t.textContent='Copied';setTimeout(()=>{t.textContent=o},1500)"
              class="text-sm text-base-content/70 hover:text-base-content border border-base-content/15 hover:border-base-content/40 rounded-md px-3 transition-colors"
            >
              Copy
            </button>
          </div>
        </section>

        <.form
          for={%{}}
          as={:invite}
          phx-change="validate"
          phx-submit="save"
          class="mt-10"
        >
          <label for="invite_label" class="block text-sm font-medium">
            Label <span class="text-base-content/55 font-normal">(optional)</span>
          </label>
          <p class="mt-1 text-sm text-base-content/65 max-w-prose">
            Just for you — helps tell links apart later.
          </p>
          <input
            type="text"
            id="invite_label"
            name="invite[label]"
            value={@label}
            maxlength="80"
            autocomplete="off"
            class="mt-2 block w-full px-3 py-2 rounded-md bg-base-200/60 border border-base-content/10 text-sm focus:border-base-content/40 focus:outline-none"
          />
          <p :if={@errors[:label]} class="mt-1 text-xs text-error">
            {@errors[:label]}
          </p>

          <div class="mt-4 flex justify-end">
            <button
              type="submit"
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
            >
              Save
            </button>
          </div>
        </.form>

        <section class="mt-12 border-t border-base-content/10 pt-8">
          <p class="display text-lg">Approval</p>
          <p class="mt-2 text-sm text-base-content/70 max-w-prose">
            <span :if={@link.auto_approve_domain}>
              Anyone with an <span class="font-mono">@{@link.auto_approve_domain}</span>
              email is auto-approved. Other visitors land in pending requests.
            </span>
            <span :if={is_nil(@link.auto_approve_domain)}>
              Every visitor lands in pending requests for an admin to review.
            </span>
          </p>
          <p class="mt-2 text-sm text-base-content/55 max-w-prose">
            Approval rules are append-only — to change them, create a new
            link with the rules you want and disable this one.
          </p>
        </section>

        <section class="mt-12 border-t border-base-content/10 pt-8">
          <p class="display text-lg">Lifecycle</p>
          <dl class="mt-4 text-sm grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-base-content/75">
            <dt class="text-base-content/55">Created</dt>
            <dd>{Calendar.strftime(@link.inserted_at, "%b %-d, %Y")}</dd>

            <dt :if={@link.expires_at} class="text-base-content/55">Expires</dt>
            <dd :if={@link.expires_at}>
              {Calendar.strftime(@link.expires_at, "%b %-d, %Y")}
            </dd>

            <dt :if={@link.disabled_at} class="text-base-content/55">Disabled</dt>
            <dd :if={@link.disabled_at}>
              {Calendar.strftime(@link.disabled_at, "%b %-d, %Y")}
            </dd>
          </dl>

          <div class="mt-6">
            <button
              :if={link_active?(@link)}
              type="button"
              phx-click="disable"
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-error/40 text-error hover:bg-error/5 text-sm font-medium tracking-tight transition-colors"
            >
              Disable link
            </button>
            <button
              :if={not link_active?(@link) and @link.disabled_at}
              type="button"
              phx-click="enable"
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-success/40 text-success hover:bg-success/5 text-sm font-medium tracking-tight transition-colors"
            >
              Re-enable link
            </button>
            <p
              :if={not link_active?(@link) and is_nil(@link.disabled_at)}
              class="text-sm text-base-content/55"
            >
              This link is past its expiry date. Create a new one to keep inviting.
            </p>
          </div>
        </section>
      </main>
    </div>
    """
  end
end
