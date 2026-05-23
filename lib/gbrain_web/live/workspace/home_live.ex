defmodule GBrainWeb.Workspace.HomeLive do
  @moduledoc """
  Workspace entry point at `/workspace`. Acts as a router:

    * **Single org** — redirect straight into `/workspace/orgs/:id`.
      The user almost certainly doesn't care about a "pick an org"
      step when there's only one to pick.
    * **Multiple orgs** — render a picker. Each org card shows its
      brain count and links to its dashboard.
    * **No orgs** (defensive — `Orgs.ensure_default_for/1` runs on
      first sign-in, so this should never happen) — show an empty
      state with a link back home.

  Auth: signed-in user only. Anonymous bounces to `/`.
  """

  use GBrainWeb, :live_view

  alias GBrain.{Harnesses, Orgs}
  alias GBrainWeb.Workspace.Layout
  import GBrainWeb.Workspace.UI

  @impl true
  def mount(_params, _session, socket) do
    case socket.assigns[:current_user] do
      nil ->
        {:ok,
         socket
         |> put_flash(:error, "Sign in to see your brains.")
         |> redirect(to: ~p"/")}

      user ->
        case Orgs.list_for_user(user) do
          [%{org: org}] ->
            # Single org: skip the picker entirely — head straight in.
            {:ok, redirect(socket, to: ~p"/workspace/orgs/#{org.id}")}

          orgs when is_list(orgs) ->
            org_summaries =
              Enum.map(orgs, fn %{org: org} ->
                %{org: org, brain_count: length(Harnesses.list_for_org(org))}
              end)

            {:ok,
             socket
             |> assign(:page_title, "Pick a workspace")
             |> assign(:user, user)
             |> assign(:org_summaries, org_summaries)}
        end
    end
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col">
      <Layout.header
        current_user={@user}
        current_membership={@current_membership}
        other_memberships={@other_memberships}
      />

      <main id="main-content" class="flex-1 max-w-5xl mx-auto w-full px-6 pt-12 pb-16">
        <.page_header eyebrow="Workspace" title="Pick a workspace">
          <:subtitle>
            You're a member of more than one. Open the one you want to work in;
            you can always switch back here from any brain page.
          </:subtitle>
        </.page_header>

        <.empty_state :if={@org_summaries == []} />

        <ul :if={@org_summaries != []} class="mt-8 grid grid-cols-1 sm:grid-cols-2 gap-4">
          <li :for={s <- @org_summaries}>
            <.org_card org={s.org} brain_count={s.brain_count} />
          </li>
        </ul>
      </main>
    </div>
    """
  end

  attr :org, :map, required: true
  attr :brain_count, :integer, required: true

  defp org_card(assigns) do
    ~H"""
    <.link
      navigate={~p"/workspace/orgs/#{@org.id}"}
      class="group flex flex-col h-44 p-6 rounded-2xl border border-base-content/10 hover:border-base-content/30 hover:bg-base-200/40 transition-all"
    >
      <p class="display text-2xl tracking-tight leading-tight group-hover:text-primary transition-colors break-words">
        {@org.name}
      </p>
      <p class="mt-auto text-sm text-base-content/55 group-hover:text-base-content/80 transition-colors">
        {brain_summary(@brain_count)}
      </p>
    </.link>
    """
  end

  defp brain_summary(0), do: "No brains yet — start your first."
  defp brain_summary(1), do: "1 brain."
  defp brain_summary(n), do: "#{n} brains."

  defp empty_state(assigns) do
    ~H"""
    <div class="mt-10 rounded-lg border border-base-content/10 p-10 text-center">
      <p class="display text-xl">No workspaces yet.</p>
      <p class="mt-2 text-base-content/60">
        This shouldn't happen — sign in normally creates one for you.
      </p>
      <.link
        navigate={~p"/home"}
        class="mt-6 inline-block underline opacity-70 hover:opacity-100"
      >
        Back to home
      </.link>
    </div>
    """
  end
end
