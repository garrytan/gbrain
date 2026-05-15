defmodule GBrainWeb.Workspace.HarnessSearchLive do
  @moduledoc """
  Search inside a brain. Single hybrid search box (vector + keyword +
  backlink-boosted via upstream's `search` MCP tool). Results land as a
  ranked list with snippet, click-through to the page-detail view at
  `/brains/:id/records/:slug`.

  Query lives in `?q=` so results are linkable; submit-to-search keeps
  load off the upstream brain (no per-keystroke probes).
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrainWeb.Workspace.HarnessAccess
  import GBrainWeb.Workspace.HarnessSidebar.Components

  @impl true
  def mount(%{"harness_id" => harness_id}, _session, socket) do
    case HarnessAccess.authorize(socket.assigns[:current_user], harness_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, harness, org} ->
        if connected?(socket) and harness.machine_id do
          Phoenix.PubSub.subscribe(
            GBrain.PubSub,
            GBrain.Machines.health_topic(harness.machine_id)
          )
        end

        {:ok,
         socket
         |> assign(:page_title, "#{harness.name} — Search")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:status, Harnesses.derive_status(harness))
         |> assign(:query, "")
         |> assign(:results, nil)
         |> assign(:searching?, false)
         |> assign(:error, nil)}
    end
  end

  @impl true
  def handle_info({:health_change, _derived}, socket) do
    {:noreply, assign(socket, :status, Harnesses.derive_status(socket.assigns.harness))}
  end

  @impl true
  def handle_params(params, _uri, socket) do
    q = params |> Map.get("q", "") |> String.trim()

    socket =
      socket
      |> assign(:query, q)
      |> run_search(q)

    {:noreply, socket}
  end

  @impl true
  def handle_event("submit", %{"q" => q}, socket) do
    q = String.trim(q)
    path = ~p"/workspace/harnesses/#{socket.assigns.harness.id}/search?#{[q: q]}"
    {:noreply, push_patch(socket, to: path, replace: false)}
  end

  defp run_search(socket, "") do
    socket
    |> assign(:results, nil)
    |> assign(:searching?, false)
    |> assign(:error, nil)
  end

  defp run_search(socket, q) when is_binary(q) do
    case Harnesses.search(socket.assigns.harness, q, limit: 25) do
      {:ok, results} when is_list(results) ->
        normalized = Enum.map(results, &normalize_result/1)

        socket
        |> assign(:results, normalized)
        |> assign(:searching?, false)
        |> assign(:error, nil)

      {:error, reason} ->
        socket
        |> assign(:results, [])
        |> assign(:searching?, false)
        |> assign(:error, format_error(reason))

      _ ->
        socket
        |> assign(:results, [])
        |> assign(:searching?, false)
        |> assign(:error, "Unexpected response from the brain.")
    end
  end

  @doc """
  Normalize a single upstream search result. Upstream's exact field set
  varies by version; we accept any of `slug` / `path` for the page id,
  any of `title` / `name`, any of `snippet` / `excerpt`. Returns a map
  with `:slug`, `:title`, `:snippet`, `:score` fields. Public for unit
  testing.
  """
  def normalize_result(%{} = r) do
    %{
      slug: Map.get(r, "slug") || Map.get(r, "path") || "",
      title: Map.get(r, "title") || Map.get(r, "name") || Map.get(r, "slug") || "",
      snippet: Map.get(r, "snippet") || Map.get(r, "excerpt") || "",
      score: Map.get(r, "score")
    }
  end

  def normalize_result(_), do: %{slug: "", title: "", snippet: "", score: nil}

  defp format_error({:mcp_request_failed, reason}), do: "Brain didn't respond: #{inspect(reason)}"
  defp format_error(reason), do: inspect(reason)

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} harness={@harness} status={@status} section={:search} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:search}
        />

        <div class="max-w-4xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <header class="mb-8">
            <h1 class="display text-3xl tracking-tight">Search</h1>
            <p class="mt-2 text-base-content/65 text-sm">
              Hybrid search across this brain — vector similarity plus keyword
              matching, with backlink-boosted ranking.
            </p>
          </header>

          <.form
            for={%{}}
            as={:search}
            phx-submit="submit"
            class="mb-8"
          >
            <label for="brain-search-q" class="sr-only">Search this brain</label>
            <div class="flex flex-col sm:flex-row gap-3 sm:items-start">
              <input
                id="brain-search-q"
                type="search"
                name="q"
                value={@query}
                placeholder="Try: founder mode, sf planning, jane doe…"
                autocomplete="off"
                spellcheck="false"
                autofocus
                class="flex-1 block w-full rounded-md border border-base-content/20 bg-base-100 px-3.5 py-2.5 text-base focus:border-base-content/55 focus:outline-none focus:ring-1 focus:ring-base-content/20 transition-colors"
              />
              <button
                type="submit"
                class="inline-flex items-center justify-center min-h-[44px] px-5 rounded bg-base-content text-base-100 hover:bg-base-content/90 text-sm font-medium tracking-tight transition-colors"
              >
                Search
              </button>
            </div>
          </.form>

          <%= cond do %>
            <% @error -> %>
              <div class="rounded-md border border-error/30 bg-error/5 p-4 text-sm">
                <p class="font-medium text-error">Search failed</p>
                <p class="mt-1 text-base-content/70">{@error}</p>
              </div>
            <% @query == "" -> %>
              <.search_intro />
            <% @results == [] -> %>
              <div class="text-base-content/60 text-sm">
                No matches for <span class="font-medium">{@query}</span>.
              </div>
            <% true -> %>
              <ul class="divide-y divide-base-content/10 border-y border-base-content/10">
                <li :for={result <- @results} class="py-4">
                  <.link
                    patch={~p"/workspace/harnesses/#{@harness.id}/records/#{Path.split(result.slug)}"}
                    class="block group"
                  >
                    <div class="flex items-baseline justify-between gap-4">
                      <h3 class="text-base font-medium group-hover:text-primary transition-colors">
                        {result.title}
                      </h3>
                      <span :if={result.score} class="text-xs text-base-content/40 shrink-0">
                        {format_score(result.score)}
                      </span>
                    </div>
                    <p class="text-xs text-base-content/55 mt-0.5">{result.slug}</p>
                    <p
                      :if={result.snippet != ""}
                      class="text-sm text-base-content/75 mt-2 line-clamp-3"
                    >
                      {result.snippet}
                    </p>
                  </.link>
                </li>
              </ul>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  defp search_intro(assigns) do
    ~H"""
    <div class="text-base-content/60 text-sm">
      <p>
        Type a phrase to search across this brain. Results rank by hybrid
        relevance — semantic match, keyword overlap, and how well-connected
        the page is to the rest of your brain.
      </p>
      <p class="mt-3">
        Searches don't go through the agent, so they work even when nothing
        is connected.
      </p>
    </div>
    """
  end

  defp format_score(score) when is_float(score), do: :erlang.float_to_binary(score, decimals: 2)
  defp format_score(score) when is_integer(score), do: to_string(score)
  defp format_score(_), do: ""
end
