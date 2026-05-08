defmodule GBrainWeb.Admin.HarnessSkillsLive do
  @moduledoc """
  Skills inventory for a brain — operator view of every skill the
  brain knows about (bundled or installed), with eligibility/disabled
  signals.

  Originally lived under /workspace; relocated to /admin because
  it's operator-shaped (technical state of installed skills),
  not user-shaped. Useful for "is this brain configured the way I
  expect?" debugging. The user-facing surfaces under /workspace are
  Chat, Notes, Settings.

  Data comes from `Harnesses.list_skills/1`, which speaks to the
  openclaw gateway's `skills.status` method over WS. Read once at
  mount; the Refresh button re-queries.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    case parse_id(harness_id) do
      {:ok, id} ->
        case Harnesses.get(id) do
          nil ->
            {:ok,
             socket
             |> put_flash(:error, "Brain not found.")
             |> redirect(to: ~p"/admin/harnesses")}

          harness ->
            harness = Harnesses.with_runtime(harness)

            {:ok,
             socket
             |> assign(:page_title, "admin · #{harness.name} · skills")
             |> assign(:harness, harness)
             |> assign(:status, Harnesses.derive_status(harness))
             |> load_skills()}
        end

      :error ->
        {:ok,
         socket
         |> put_flash(:error, "Brain not found.")
         |> redirect(to: ~p"/admin/harnesses")}
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_skills(socket)}
  end

  defp load_skills(socket) do
    case Harnesses.list_skills(socket.assigns.harness) do
      {:ok, %{"skills" => skills}} when is_list(skills) ->
        socket
        |> assign(:skills, skills)
        |> assign(:load_error, nil)

      {:ok, _other} ->
        socket
        |> assign(:skills, [])
        |> assign(:load_error, nil)

      {:error, reason} ->
        socket
        |> assign(:skills, [])
        |> assign(:load_error, reason)
    end
  end

  defp parse_id(str) do
    case Integer.parse(str) do
      {n, ""} when n > 0 -> {:ok, n}
      _ -> :error
    end
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh flex flex-col bg-base-100 text-base-content font-mono">
      <header class="border-b border-base-content/15 px-6 py-4 flex items-baseline justify-between">
        <div>
          <h1 class="text-lg">
            <.link navigate={~p"/admin/harnesses"} class="opacity-60 hover:opacity-100">
              admin
            </.link>
            <span class="opacity-30">/</span>
            <.link
              navigate={~p"/admin/harnesses/#{@harness.id}/activity"}
              class="opacity-60 hover:opacity-100"
            >
              brain #{@harness.id}
            </.link>
            <span class="opacity-30">/</span>
            skills <span class="opacity-50">— {@harness.name}</span>
          </h1>
          <p class="text-xs opacity-55 mt-1">
            org_id={@harness.org_id} · derived_status={@status}
            <%= if @skills != [] do %>
              <span class="opacity-50">·</span> {length(@skills)} total · {Enum.count(
                @skills,
                & &1["eligible"]
              )} ready
            <% end %>
          </p>
        </div>
        <button
          phx-click="refresh"
          class="text-xs opacity-60 hover:opacity-100 transition-opacity"
        >
          refresh
        </button>
      </header>

      <main id="main-content" class="flex-1 overflow-y-auto px-6 py-4">
        <%= cond do %>
          <% @load_error -> %>
            <.error_panel reason={@load_error} status={@status} />
          <% @skills == [] -> %>
            <p class="opacity-55 text-sm">No skills found.</p>
          <% true -> %>
            <ul class="flex flex-col gap-2">
              <%= for skill <- @skills do %>
                <.skill_row skill={skill} />
              <% end %>
            </ul>
        <% end %>
      </main>
    </div>
    """
  end

  attr :skill, :map, required: true

  defp skill_row(assigns) do
    ~H"""
    <li class="flex gap-3 p-3 rounded border border-base-content/10 bg-base-content/[0.02]">
      <div class="text-xl leading-none w-7 shrink-0 pt-0.5">
        {@skill["emoji"] || "·"}
      </div>
      <div class="min-w-0 flex-1">
        <div class="flex items-baseline gap-2 flex-wrap">
          <span class="font-semibold">{@skill["name"]}</span>
          <span class="text-xs opacity-50">{@skill["skillKey"]}</span>
          <%= for badge <- skill_badges(@skill) do %>
            <span class={"text-[10px] px-1.5 py-0.5 rounded " <> badge.class}>
              {badge.label}
            </span>
          <% end %>
        </div>
        <p class="text-xs opacity-70 mt-1">{@skill["description"]}</p>
      </div>
    </li>
    """
  end

  attr :reason, :any, required: true
  attr :status, :atom, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="p-3 rounded border border-warning/30 bg-warning/5 text-xs">
      <p class="font-semibold">Couldn't load skills.</p>
      <p class="opacity-70 mt-1">{error_message(@reason, @status)}</p>
    </div>
    """
  end

  defp skill_badges(skill) do
    []
    |> badge_if(skill["always"], "Always on", "bg-primary/15 text-primary")
    |> badge_if(skill["disabled"], "Disabled", "bg-base-content/10 text-base-content/60")
    |> badge_if(
      skill["blockedByAllowlist"],
      "Blocked",
      "bg-error/15 text-error"
    )
    |> badge_if(
      skill["eligible"] == false and not skill["disabled"],
      "Missing requirements",
      "bg-warning/15 text-warning"
    )
  end

  defp badge_if(badges, false, _label, _class), do: badges
  defp badge_if(badges, nil, _label, _class), do: badges

  defp badge_if(badges, true, label, class),
    do: badges ++ [%{label: label, class: class}]

  defp error_message(:no_machine, _),
    do: "This brain hasn't been set up yet."

  defp error_message(:no_endpoint_url, :running),
    do: "This brain is running but isn't reachable. Try reprovisioning to repair it."

  defp error_message(:no_endpoint_url, _),
    do: "This brain isn't reachable yet — wait for setup to finish, then refresh."

  defp error_message(:no_credentials, _),
    do: "This brain hasn't been paired yet. Reprovision to fix it."

  defp error_message(:gateway_readiness_timeout, _),
    do: "This brain didn't answer in time. It may still be starting up — try again in a moment."

  defp error_message(:pairing_timeout, _),
    do: "This brain hasn't finished pairing yet. Wait another minute, then refresh."

  defp error_message({:rpc_error, %{"message" => "pairing required"}}, _),
    do: "This brain hasn't finished pairing yet. Wait a moment, then refresh."

  defp error_message({:rpc_error, %{"message" => msg}}, _) when is_binary(msg),
    do: msg

  defp error_message({:rpc_error, _}, _),
    do: "Couldn't reach this brain right now. Try again in a moment."

  defp error_message(reason, _) do
    require Logger

    Logger.warning(
      "[admin.brain_skills] unmapped skills error reaching the UI: #{inspect(reason)} — add an error_message/2 clause"
    )

    "Couldn't load skills right now. Try again in a moment."
  end
end
