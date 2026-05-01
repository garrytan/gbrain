defmodule GBrainWeb.Workspace.InviteLinkEditLive do
  @moduledoc """
  Edit screen for a single invitation link at
  `/workspace/orgs/:org_id/members/invite-links/:id/edit`.

  All settings are editable: name, approval rule, expiry. Same
  three radio modes as the wizard for approval (work-domain auto,
  other-domain auto, manual). Disable / re-enable lives in a
  separate Lifecycle section — recoverable, no confirmation page.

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
         |> put_flash(:error, "Sign in to manage invitation links.")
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
         |> put_flash(:error, "Only admins can manage invitation links.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/members")}

      is_nil(link) or link.org_id != org.id ->
        {:ok,
         socket
         |> put_flash(:error, "Invitation link not found.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}/members")}

      true ->
        {:ok, assign_state(socket, org, user, link)}
    end
  end

  defp assign_state(socket, org, user, link) do
    work_domain = Orgs.work_email_domain(user)
    {mode, other_domain} = derive_mode(link, work_domain)

    socket
    |> assign(:page_title, "Invitation link — #{org.name}")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:link, link)
    |> assign(:work_domain, work_domain)
    |> assign(:label, link.label || Orgs.default_invite_link_label())
    |> assign(:mode, mode)
    |> assign(:other_domain, other_domain)
    |> assign(:expires_on, expires_on_iso(link.expires_at))
    |> assign(:errors, %{})
  end

  # Map the persisted auto_approve_domain into the form's mode +
  # other_domain inputs. If the link's domain matches the admin's
  # work domain, surface that (so the work_domain radio is selected
  # and the input stays empty); otherwise it's a custom partner
  # domain and we pre-fill the input.
  defp derive_mode(%{auto_approve_domain: nil}, _), do: {:manual, ""}

  defp derive_mode(%{auto_approve_domain: dom}, work_domain) do
    if dom == work_domain, do: {:work_domain, ""}, else: {:other_domain, dom}
  end

  defp expires_on_iso(nil), do: ""
  defp expires_on_iso(%DateTime{} = dt), do: DateTime.to_date(dt) |> Date.to_iso8601()

  @impl true
  def handle_event("validate", %{"invite" => params}, socket) do
    {:noreply,
     socket
     |> assign(:mode, mode_atom(params["mode"], socket.assigns.mode))
     |> assign(:other_domain, params["other_domain"] || socket.assigns.other_domain)
     |> assign(:label, params["label"] || socket.assigns.label)
     |> assign(:expires_on, params["expires_on"] || socket.assigns.expires_on)
     |> assign(:errors, %{})}
  end

  @impl true
  def handle_event("save", %{"invite" => params}, socket) do
    %{link: link, user: user, org: org, work_domain: work_domain} = socket.assigns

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

    case parse_expires(params["expires_on"]) do
      {:error, msg} ->
        {:noreply,
         socket
         |> assign(:label, label)
         |> assign(:mode, mode)
         |> assign(:other_domain, other_domain)
         |> assign(:expires_on, params["expires_on"] || "")
         |> assign(:errors, %{expires_at: msg})}

      {:ok, expires_at} ->
        attrs = %{
          "label" => label,
          "auto_approve_domain" => auto_approve_domain,
          "expires_at" => expires_at
        }

        case Orgs.update_invite_link(link, user, attrs) do
          {:ok, updated} ->
            {:noreply,
             socket
             |> assign_state(org, user, updated)
             |> put_flash(:info, "Saved.")}

          {:error, :unauthorized} ->
            {:noreply,
             socket
             |> put_flash(:error, "Admins only.")
             |> redirect(to: ~p"/workspace/orgs/#{org.id}/members")}

          {:error, %Ecto.Changeset{} = cs} ->
            errors = Map.new(cs.errors, fn {field, {msg, _}} -> {field, msg} end)

            {:noreply,
             socket
             |> assign(:label, label)
             |> assign(:mode, mode)
             |> assign(:other_domain, other_domain)
             |> assign(:errors, errors)}
        end
    end
  end

  @impl true
  def handle_event("disable", _params, socket) do
    %{link: link, user: user, org: org} = socket.assigns

    case Orgs.disable_invite_link(link, user) do
      {:ok, updated} ->
        {:noreply,
         socket
         |> assign_state(org, user, updated)
         |> put_flash(:info, "Link disabled.")}

      {:error, :already_disabled} ->
        {:noreply, socket}

      {:error, _} ->
        {:noreply, put_flash(socket, :error, "Couldn't disable that link.")}
    end
  end

  @impl true
  def handle_event("enable", _params, socket) do
    %{link: link, user: user, org: org} = socket.assigns

    case Orgs.enable_invite_link(link, user) do
      {:ok, updated} ->
        {:noreply,
         socket
         |> assign_state(org, user, updated)
         |> put_flash(:info, "Link re-enabled.")}

      {:error, :not_disabled} ->
        {:noreply, socket}

      {:error, _} ->
        {:noreply, put_flash(socket, :error, "Couldn't re-enable that link.")}
    end
  end

  defp mode_atom("work_domain", _), do: :work_domain
  defp mode_atom("other_domain", _), do: :other_domain
  defp mode_atom("manual", _), do: :manual
  defp mode_atom(_, fallback), do: fallback

  # Convert a "YYYY-MM-DD" from the date input to a UTC datetime at
  # end-of-day so a "May 1" expiry doesn't cut off mid-morning. Empty
  # → nil (no expiry, allowed at the schema level even though the UI
  # always pre-fills a date).
  defp parse_expires(nil), do: {:ok, nil}
  defp parse_expires(""), do: {:ok, nil}

  defp parse_expires(iso) when is_binary(iso) do
    case Date.from_iso8601(iso) do
      {:ok, date} ->
        {:ok, DateTime.new!(date, ~T[23:59:59.000000], "Etc/UTC")}

      _ ->
        {:error, "must be a date like 2026-05-01"}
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
        <GBrainWeb.Layouts.flash_group flash={@flash} />

        <p class="text-xs tracking-[0.2em] uppercase opacity-60">
          <.link
            navigate={~p"/workspace/orgs/#{@org.id}/members"}
            class="hover:text-base-content/80"
          >
            {@org.name} · Team
          </.link>
        </p>
        <h1 class="display text-4xl tracking-tight mt-1">Invitation link</h1>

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
                <p :if={@work_domain} class="mt-1 text-sm text-base-content/65">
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
                <p class="mt-1 text-sm text-base-content/65 max-w-prose">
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
                  class="mt-1 text-sm text-error"
                >
                  {@errors[:auto_approve_domain]}
                </p>
              </.mode_radio>

              <.mode_radio
                value="manual"
                checked={@mode == :manual}
                title="Approve each request manually"
              >
                <p class="mt-1 text-sm text-base-content/65 max-w-prose">
                  Visitors hit the link, sign in, and land in your pending-
                  requests inbox. Approve each one before they're a member.
                </p>
              </.mode_radio>
            </div>
          </fieldset>

          <div>
            <label for="invite_label" class="block text-sm font-medium">Name</label>
            <p class="mt-1 text-sm text-base-content/65 max-w-prose">
              Helps you tell links apart later.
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
            <p :if={@errors[:label]} class="mt-1 text-sm text-error">
              {@errors[:label]}
            </p>
          </div>

          <div>
            <label for="invite_expires_on" class="block text-sm font-medium">Expires on</label>
            <p class="mt-1 text-sm text-base-content/65 max-w-prose">
              After this date, the link stops admitting new requests.
              Defaults to a year out for new links.
            </p>
            <input
              type="date"
              id="invite_expires_on"
              name="invite[expires_on]"
              value={@expires_on}
              class="mt-2 block w-full px-3 py-2 rounded-md bg-base-200/60 border border-base-content/10 text-sm focus:border-base-content/40 focus:outline-none"
            />
            <p :if={@errors[:expires_at]} class="mt-1 text-sm text-error">
              {@errors[:expires_at]}
            </p>
          </div>

          <div class="flex flex-col-reverse sm:flex-row sm:justify-end gap-3 pt-2">
            <.link
              navigate={~p"/workspace/orgs/#{@org.id}/members"}
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded border border-base-content/25 hover:border-base-content/55 hover:bg-base-content/5 text-sm font-medium tracking-tight transition-colors"
            >
              Back to Team
            </.link>
            <button
              type="submit"
              class="inline-flex items-center justify-center min-h-[44px] px-5 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
            >
              Save
            </button>
          </div>
        </.form>

        <section class="mt-12 border-t border-base-content/10 pt-8">
          <p class="display text-lg">Lifecycle</p>
          <p class="mt-2 text-sm text-base-content/65 max-w-prose">
            Created {Calendar.strftime(@link.inserted_at, "%b %-d, %Y")}
            <%= if @link.disabled_at do %>
              · disabled {Calendar.strftime(@link.disabled_at, "%b %-d, %Y")}
            <% end %>.
          </p>

          <div class="mt-4">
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
              class="text-sm text-base-content/65"
            >
              This link is past its expiry date. Save with a future date above to keep inviting.
            </p>
          </div>
        </section>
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
