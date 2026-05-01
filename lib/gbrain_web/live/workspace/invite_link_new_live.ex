defmodule GBrainWeb.Workspace.InviteLinkNewLive do
  @moduledoc """
  The "create an invitation link" wizard at
  `/workspace/orgs/:org_id/members/invite-links/new`.

  Why a wizard, not an inline form: most admins make exactly one link
  and copy it to their team. The /members page should look uncluttered
  by default. This page walks through the two real choices (who gets
  auto-approved + an optional label), keeps consequences in plain
  prose next to each radio, and submits to a single create call.

  Approval modes:

    * `:work_domain` — auto-approve anyone whose email domain matches
      the admin's work email (e.g. all `@overton.xyz` users skip the
      approval gate). Default when the admin has a non-public email.
    * `:other_domain` — auto-approve a different domain typed by the
      admin. For "I'm sharing this with the marketing team at our
      partner agency" cases.
    * `:manual` — every visitor lands as a pending request that an
      admin clears from /members. Default for personal-email accounts.

  Admin-only. Non-admin members are redirected to the org dashboard.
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
         |> put_flash(:error, "Sign in to invite people.")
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
         |> put_flash(:error, "Only admins can issue invitation links.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/members")}

      true ->
        work_domain = Orgs.work_email_domain(user)
        default_mode = if work_domain, do: :work_domain, else: :manual

        {:ok,
         socket
         |> assign(:page_title, "New invitation link — #{org.name}")
         |> assign(:user, user)
         |> assign(:org, org)
         |> assign(:work_domain, work_domain)
         |> assign(:mode, default_mode)
         |> assign(:other_domain, "")
         |> assign(:label, Orgs.default_invite_link_label())
         |> assign(:errors, %{})}
    end
  end

  @impl true
  def handle_event("validate", %{"invite" => params}, socket) do
    {:noreply,
     socket
     |> assign(:mode, mode_atom(params["mode"], socket.assigns.mode))
     |> assign(:other_domain, params["other_domain"] || "")
     |> assign(:label, params["label"] || "")
     |> assign(:errors, %{})}
  end

  @impl true
  def handle_event("create", %{"invite" => params}, socket) do
    %{org: org, user: user, work_domain: work_domain} = socket.assigns
    mode = mode_atom(params["mode"], socket.assigns.mode)

    label =
      case params["label"] |> to_string() |> String.trim() do
        "" -> Orgs.default_invite_link_label()
        other -> other
      end

    other_domain = params["other_domain"] |> to_string() |> String.trim()

    auto_approve_domain =
      case mode do
        :work_domain -> work_domain
        :other_domain -> other_domain
        :manual -> nil
      end

    attrs =
      %{"label" => label}
      |> maybe_put("auto_approve_domain", auto_approve_domain)

    case Orgs.create_invite_link(org, user, attrs) do
      {:ok, _link} ->
        {:noreply,
         socket
         |> put_flash(:info, "Invitation link created — copy it from the team page.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/members")}

      {:error, :unauthorized} ->
        {:noreply, put_flash(socket, :error, "Admins only.")}

      {:error, %Ecto.Changeset{} = cs} ->
        errors = Map.new(cs.errors, fn {field, {msg, _}} -> {field, msg} end)

        {:noreply,
         socket
         |> assign(:mode, mode)
         |> assign(:other_domain, other_domain)
         |> assign(:label, label)
         |> assign(:errors, errors)
         |> put_flash(:error, "Couldn't create that link — see below.")}
    end
  end

  defp mode_atom("work_domain", _), do: :work_domain
  defp mode_atom("other_domain", _), do: :other_domain
  defp mode_atom("manual", _), do: :manual
  defp mode_atom(_, fallback), do: fallback

  defp maybe_put(map, _key, nil), do: map
  defp maybe_put(map, _key, ""), do: map
  defp maybe_put(map, key, value), do: Map.put(map, key, value)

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
        <GBrainWeb.Layouts.flash_group flash={@flash} />

        <p class="text-xs tracking-[0.2em] uppercase opacity-60">
          <.link
            navigate={~p"/workspace/orgs/#{@org.id}/members"}
            class="hover:text-base-content/80"
          >
            {@org.name} · Team
          </.link>
        </p>
        <h1 class="display text-4xl tracking-tight mt-1">New invitation link</h1>
        <p class="mt-3 text-base-content/65 max-w-prose">
          Generate a link that anyone you share it with can use to join {@org.name}. You decide whether their request needs your approval.
        </p>

        <.form
          for={%{}}
          as={:invite}
          phx-change="validate"
          phx-submit="create"
          class="mt-10 space-y-8"
        >
          <fieldset>
            <legend class="display text-lg">When someone clicks the link…</legend>

            <div class="mt-4 space-y-3">
              <.mode_radio
                value="work_domain"
                checked={@mode == :work_domain}
                disabled={is_nil(@work_domain)}
                title={
                  if @work_domain,
                    do: "Auto-approve anyone with @#{@work_domain}",
                    else: "Auto-approve a work email domain"
                }
              >
                <p :if={@work_domain} class="mt-1 text-sm text-base-content/60">
                  Best for getting your whole company in. Anyone with a
                  <span class="font-mono">@{@work_domain}</span>
                  email skips the approval gate.
                </p>
                <p :if={is_nil(@work_domain)} class="mt-1 text-sm text-base-content/55">
                  Your sign-in email is on a public provider, so we can't
                  recommend a domain. Pick one of the other options.
                </p>
              </.mode_radio>

              <.mode_radio
                value="other_domain"
                checked={@mode == :other_domain}
                title="Auto-approve a different domain"
              >
                <p class="mt-1 text-sm text-base-content/60 max-w-prose">
                  For sharing with a partner team — e.g. invite the entire
                  <span class="font-mono">@partner.com</span>
                  group, not your own coworkers.
                </p>
                <div :if={@mode == :other_domain} class="mt-3 flex items-stretch gap-2">
                  <div class="flex-1 flex items-center gap-1 px-3 py-2 rounded-md bg-base-200/60 border border-base-content/10 focus-within:border-base-content/40">
                    <span class="text-sm text-base-content/55 select-none">@</span>
                    <input
                      type="text"
                      name="invite[other_domain]"
                      value={@other_domain}
                      placeholder="acme.com"
                      autocomplete="off"
                      autocapitalize="off"
                      spellcheck="false"
                      class="flex-1 bg-transparent border-0 p-0 text-sm placeholder:text-base-content/40 focus:outline-none focus:ring-0"
                    />
                  </div>
                </div>
                <p
                  :if={@errors[:auto_approve_domain]}
                  class="mt-1 text-xs text-error"
                >
                  {@errors[:auto_approve_domain]}
                </p>
              </.mode_radio>

              <.mode_radio
                value="manual"
                checked={@mode == :manual}
                title="Approve each request manually"
              >
                <p class="mt-1 text-sm text-base-content/60 max-w-prose">
                  Visitors hit the link, sign in, and land in your pending-
                  requests inbox. Approve each one before they're a member.
                </p>
              </.mode_radio>
            </div>
          </fieldset>

          <div>
            <label for="invite_label" class="block text-sm font-medium">
              Name
            </label>
            <p class="mt-1 text-sm text-base-content/65 max-w-prose">
              Helps you tell links apart later. Examples:
              "Editorial team", "Garry's list contractors".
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
          </div>

          <div class="flex flex-col-reverse sm:flex-row sm:justify-end gap-3 pt-2">
            <.link
              navigate={~p"/workspace/orgs/#{@org.id}/members"}
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
            >
              Cancel
            </.link>
            <button
              type="submit"
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
            >
              Create link
            </button>
          </div>
        </.form>
      </main>
    </div>
    """
  end

  attr :value, :string, required: true
  attr :checked, :boolean, required: true
  attr :title, :string, required: true
  attr :disabled, :boolean, default: false
  slot :inner_block, required: true

  defp mode_radio(assigns) do
    ~H"""
    <label class={[
      "block rounded-lg border p-4 cursor-pointer transition-colors",
      @checked && "border-base-content/40 bg-base-200/40",
      not @checked && "border-base-content/15 hover:border-base-content/30",
      @disabled && "opacity-50 cursor-not-allowed"
    ]}>
      <div class="flex items-start gap-3">
        <input
          type="radio"
          name="invite[mode]"
          value={@value}
          checked={@checked}
          disabled={@disabled}
          class="mt-0.5 accent-base-content"
        />
        <div class="flex-1 min-w-0">
          <p class="font-medium tracking-tight">{@title}</p>
          {render_slot(@inner_block)}
        </div>
      </div>
    </label>
    """
  end
end
