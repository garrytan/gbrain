defmodule GBrainWeb.Workspace.OrgSettingsLive do
  @moduledoc """
  Org settings hub at `/workspace/orgs/:id/settings`. Admin-only.

  The page is a card grid that fans out to every management surface
  for the workspace — brains, members + invitation links, billing,
  API key, rename. Each card opens its own page so this surface
  stays scannable.

  Layout, in scan order:

    * **Hero** — workspace title "_<Name>_ Account" with a vitals
      strip beneath (created date, member count, brain count). Reads
      different from the cards below by design: it's the *summary*,
      they're the actions.
    * **Settings** — card grid linking to per-resource pages.
    * **Danger zone** — delete-workspace, gated behind a
      confirmation page.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Harnesses, Orgs}
  alias GBrainWeb.Workspace.Layout
  import GBrainWeb.Workspace.UI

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
         |> redirect(to: ~p"/workspace")}

      not Orgs.member?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "You don't have access to that org.")
         |> redirect(to: ~p"/workspace")}

      not Orgs.admin?(org, user) ->
        {:ok,
         socket
         |> put_flash(:error, "Only admins can edit org settings.")
         |> redirect(to: ~p"/workspace/orgs/#{org.id}")}

      true ->
        {:ok, assign_state(socket, org, user)}
    end
  end

  defp assign_state(socket, org, user) do
    members = Orgs.list_members(org)
    brains = Harnesses.list_for_org(org)

    socket
    |> assign(:page_title, "#{org.name} — Settings")
    |> assign(:user, user)
    |> assign(:org, org)
    |> assign(:member_count, length(members))
    |> assign(:brain_count, length(brains))
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_org={@org}
        current_user_is_admin?={true}
        current_membership={@current_membership}
        other_memberships={@other_memberships}
      />

      <main id="main-content" class="flex-1 max-w-3xl mx-auto w-full px-6 pt-12 pb-16">
        <%!-- Hero — workspace title + vitals strip. Visually
              distinct from the settings cards below: bigger type, a
              tighter info layout, no rule above. ----------------- --%>
        <section>
          <h1 class="display text-4xl md:text-5xl tracking-tight leading-[1.05]">
            <.link
              navigate={~p"/workspace/orgs/#{@org.id}"}
              class="underline underline-offset-[6px] decoration-base-content/20 hover:decoration-base-content/60 transition-colors"
            >
              {@org.name}
            </.link>
            <span class="text-base-content/45">Account</span>
          </h1>

          <dl class="mt-6 grid grid-cols-3 gap-x-6 gap-y-2 text-sm border-y border-base-content/10 py-4">
            <div>
              <dt class="text-base-content/55 uppercase tracking-[0.18em] text-xs">
                Brains
              </dt>
              <dd class="display text-2xl tracking-tight mt-1 tabular-nums">
                {@brain_count}
              </dd>
            </div>
            <div>
              <dt class="text-base-content/55 uppercase tracking-[0.18em] text-xs">
                Members
              </dt>
              <dd class="display text-2xl tracking-tight mt-1 tabular-nums">
                {@member_count}
              </dd>
            </div>
            <div>
              <dt class="text-base-content/55 uppercase tracking-[0.18em] text-xs">
                Since
              </dt>
              <dd class="display text-2xl tracking-tight mt-1">
                {Calendar.strftime(@org.inserted_at, "%b %Y")}
              </dd>
            </div>
          </dl>
        </section>

        <%!-- Settings card grid — fans out to per-resource pages.
              Same shape as the harness card on the org dashboard. - --%>
        <section
          aria-labelledby="settings-heading"
          class="mt-16 pt-8 border-t border-base-content/10"
        >
          <h2 id="settings-heading" class="display text-2xl tracking-tight">
            Settings
          </h2>
          <p class="mt-2 text-sm text-base-content/55 max-w-prose">
            Each opens its own page so the surface stays scannable.
          </p>

          <ul class="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
            <.settings_card
              title="Brains"
              subtitle="Spin up, rename, retire the agents in this workspace."
              navigate={~p"/workspace/orgs/#{@org.id}/settings/brains"}
            />
            <.settings_card
              title="Members"
              subtitle="The people in this workspace, plus the invitation links you've minted."
              navigate={~p"/workspace/orgs/#{@org.id}/members"}
            />
            <.settings_card
              title="Billing"
              subtitle="Subscription, credits, auto-recharge, brain allowances."
              navigate={~p"/workspace/orgs/#{@org.id}/billing"}
            />
            <.settings_card
              title="API key"
              subtitle="Your own Anthropic or OpenAI key for inference. Per-user."
              navigate={~p"/workspace/account/api-key"}
            />
            <.settings_card
              title="Rename workspace"
              subtitle={"Right now: " <> @org.name <> "."}
              navigate={~p"/workspace/orgs/#{@org.id}/settings/rename"}
            />
          </ul>
        </section>

        <%!-- Danger zone -------------------------------------------- --%>
        <.danger_zone
          label="Delete workspace"
          navigate={~p"/workspace/orgs/#{@org.id}/confirmation?intent=destroy"}
        >
          Deleting this workspace permanently destroys every brain in it
          (chat history, agent memory, Stripe subscriptions), removes every
          member's access, and deletes the workspace itself. There is no
          recovery — even support can't undo it.
        </.danger_zone>
      </main>
    </div>
    """
  end

  attr :title, :string, required: true
  attr :subtitle, :string, required: true
  attr :navigate, :string, required: true

  defp settings_card(assigns) do
    ~H"""
    <li>
      <.link
        navigate={@navigate}
        class="group block p-6 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all min-h-[44px]"
      >
        <p class="display text-xl tracking-tight group-hover:text-primary transition-colors">
          {@title}
        </p>
        <p class="text-sm text-base-content/55 mt-1">{@subtitle}</p>
      </.link>
    </li>
    """
  end
end
