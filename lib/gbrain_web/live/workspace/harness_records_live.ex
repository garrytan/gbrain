defmodule GBrainWeb.Workspace.HarnessRecordsLive do
  @moduledoc """
  Browse a brain. Single-column layout matching `HarnessScheduleLive`
  and `HarnessSkillsLive` — a header + Refresh button + a flat list of
  pages on the index; the selected page renders in the same container
  on /records/<slug>.

  Pages live under typed directories upstream — `people/`, `companies/`,
  `concepts/`, `meetings/`, `ideas/`, etc. The slug is `directory/page-name`
  (or `directory/sub/page-name` for two-level dirs like `media/articles/`).
  The directory prefix shows up as a small chip on each row so the
  grouping is visible without a separate navigation tree.

  The external-agent MCP surface is parked; see experiment/claude-desktop-oauth.
  """

  use GBrainWeb, :live_view

  alias GBrain.Harnesses
  alias GBrainWeb.Workspace.{HarnessAccess, LoadError}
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
         |> assign(:page_title, "#{harness.name} — Pages")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:harness, harness)
         |> assign(:org, org)
         |> assign(:selected, nil)
         |> assign(:rendered, nil)
         |> assign(:outgoing_links, [])
         |> assign(:backlinks, [])
         |> assign(:status, Harnesses.derive_status(harness))
         |> load_pages()}
    end
  end

  @impl true
  def handle_info({:health_change, _derived}, socket) do
    {:noreply, assign(socket, :status, Harnesses.derive_status(socket.assigns.harness))}
  end

  @impl true
  def handle_params(params, _uri, socket) do
    # The router uses `*slug` so `params["slug"]` is a list of unencoded
    # path segments — e.g. ["inbox", "foo"] for /records/inbox/foo. Join
    # back to upstream's slash-separated slug form.
    case params["slug"] do
      segments when is_list(segments) and segments != [] ->
        {:noreply, load_page(socket, Path.join(segments))}

      _ ->
        # No slug = "browsing the brain" landing. Render a "Recently
        # updated" view rather than silently picking the first page —
        # gives the user something to do other than play scroll-and-click
        # on the sidebar.
        {:noreply,
         assign(socket, selected: nil, rendered: nil, outgoing_links: [], backlinks: [])}
    end
  end

  defp load_pages(socket) do
    case Harnesses.list_pages(socket.assigns.harness, limit: 200) do
      {:ok, pages} ->
        normalized =
          pages
          |> Enum.map(fn p ->
            %{
              slug: Map.get(p, "slug"),
              title: Map.get(p, "title") || Map.get(p, "slug"),
              type: Map.get(p, "type") || "note",
              updated_at: Map.get(p, "updated_at")
            }
          end)
          # Skip null/missing slugs (defensive — upstream should never return these).
          |> Enum.reject(&(&1.slug in [nil, ""]))

        socket
        |> assign(:pages, normalized)
        |> assign(:groups, group_by_directory(normalized))
        |> assign(:load_error, nil)

      {:error, reason} ->
        msg = LoadError.report(reason, socket.assigns.harness, :records)

        socket
        |> assign(:pages, [])
        |> assign(:groups, [])
        |> assign(:load_error, msg)
    end
  end

  @doc """
  Group a flat list of pages by their slug's directory (everything before
  the last `/`). Bare top-level pages get the "(root)" key, sorted last.
  Public so the grouping is unit-testable; not part of any external API.
  """
  def group_by_directory(pages) do
    pages
    |> Enum.group_by(fn page ->
      case Path.dirname(page.slug) do
        "." -> "(root)"
        dir -> dir
      end
    end)
    |> Enum.map(fn {dir, items} ->
      %{
        dir: dir,
        label: directory_label(dir),
        count: length(items),
        pages: Enum.sort_by(items, & &1.title)
      }
    end)
    |> Enum.sort_by(fn group ->
      # Regular dirs alphabetically; root group always last.
      if group.dir == "(root)", do: {1, ""}, else: {0, group.dir}
    end)
  end

  defp directory_label("(root)"), do: "Top-level"

  defp directory_label(dir) do
    dir
    |> String.split("/")
    |> Enum.map(&humanize/1)
    |> Enum.join(" › ")
  end

  defp humanize(segment) do
    segment
    |> String.replace("-", " ")
    |> String.replace("_", " ")
    |> String.split(" ")
    |> Enum.map_join(" ", &String.capitalize/1)
  end

  defp load_page(socket, slug) do
    case Harnesses.get_page(socket.assigns.harness, slug) do
      {:ok, page} ->
        body = Map.get(page, "compiled_truth") || Map.get(page, "content") || ""
        rendered = render_markdown(body)
        timeline = Map.get(page, "timeline", "") || ""
        timeline_rendered = if timeline == "", do: nil, else: render_markdown(timeline)

        # Outgoing links: prefer whatever `get_page` returns under common
        # field names, fall back to parsing wiki-style [[links]] from the body.
        outgoing =
          (Map.get(page, "outgoing_links") ||
             Map.get(page, "links") ||
             extract_wiki_links(body))
          |> Enum.uniq()

        # Incoming backlinks via the upstream `get_backlinks` MCP tool.
        # Best-effort: a failure here doesn't block rendering the page.
        backlinks =
          case Harnesses.get_backlinks(socket.assigns.harness, slug) do
            {:ok, list} when is_list(list) -> Enum.map(list, &normalize_backlink/1)
            _ -> []
          end

        assign(socket,
          selected: %{
            slug: slug,
            title: Map.get(page, "title", slug),
            body: body,
            # Surface the structured gbrain page shape — page type
            # (one of `meeting`, `person`, `concept`, …), tags, the
            # arbitrary YAML frontmatter map, and the timeline section
            # (append-only evidence trail, split from compiled_truth at
            # the `<!-- timeline -->` sentinel on the upstream parse).
            # See garrytan/gbrain docs/GBRAIN_V0.md → "The knowledge
            # model" + src/core/markdown.ts splitBody/3.
            type: Map.get(page, "type"),
            tags: Map.get(page, "tags", []) || [],
            frontmatter: Map.get(page, "frontmatter", %{}) || %{},
            timeline_rendered: timeline_rendered
          },
          rendered: rendered,
          outgoing_links: outgoing,
          backlinks: backlinks
        )

      {:error, _reason} ->
        socket
        |> put_flash(:error, "Couldn't read that page.")
        |> assign(selected: nil, rendered: nil, outgoing_links: [], backlinks: [])
    end
  end

  @doc """
  Normalize a backlink result. Upstream returns at least `slug` and
  `title` per backlink; some versions also include `excerpt`. Public
  for unit testing.
  """
  def normalize_backlink(%{} = b) do
    %{
      slug: Map.get(b, "slug") || Map.get(b, "path") || "",
      title: Map.get(b, "title") || Map.get(b, "slug") || "",
      excerpt: Map.get(b, "excerpt") || Map.get(b, "snippet") || ""
    }
  end

  def normalize_backlink(_), do: %{slug: "", title: "", excerpt: ""}

  @doc """
  Pull `[[wiki-style/links]]` targets out of a markdown body. Returns
  `[]` for non-binary input or no matches. Public for unit testing.
  """
  def extract_wiki_links(body) when is_binary(body) do
    Regex.scan(~r/\[\[([^\]]+)\]\]/, body, capture: :all_but_first)
    |> Enum.map(fn [target] ->
      # `[[slug|display text]]` → keep slug only.
      target |> String.split("|", parts: 2) |> List.first() |> String.trim()
    end)
    |> Enum.reject(&(&1 == ""))
  end

  def extract_wiki_links(_), do: []

  defp render_markdown(body) when is_binary(body),
    do: GBrainWeb.Workspace.SafeMarkdown.render(body)

  defp render_markdown(_), do: ""

  @doc """
  Format an ISO-8601 timestamp string (or DateTime) as a human-readable
  relative time — "2h ago", "3d ago", "2026-04-12" past a week. Returns
  "" for nil or unparseable input. Public for unit testing.
  """
  def format_relative_time(nil), do: ""

  def format_relative_time(%DateTime{} = dt), do: format_relative_time(dt, DateTime.utc_now())

  def format_relative_time(iso) when is_binary(iso) do
    case DateTime.from_iso8601(iso) do
      {:ok, dt, _} -> format_relative_time(dt, DateTime.utc_now())
      _ -> ""
    end
  end

  def format_relative_time(_), do: ""

  def format_relative_time(%DateTime{} = dt, %DateTime{} = now) do
    diff_seconds = DateTime.diff(now, dt)

    cond do
      diff_seconds < 60 -> "just now"
      diff_seconds < 3600 -> "#{div(diff_seconds, 60)}m ago"
      diff_seconds < 86_400 -> "#{div(diff_seconds, 3600)}h ago"
      diff_seconds < 7 * 86_400 -> "#{div(diff_seconds, 86_400)}d ago"
      true -> Calendar.strftime(dt, "%Y-%m-%d")
    end
  end

  @impl true
  def handle_event("refresh", _params, socket) do
    {:noreply, load_pages(socket)}
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} harness={@harness} status={@status} section={:records} />

      <main id="main-content" class="flex-1 min-w-0 overflow-y-auto">
        <.mobile_brain_topbar
          user={@user}
          harness={@harness}
          status={@status}
          section={:records}
        />

        <%!-- Status banner: only when not :running. Customer-facing
              copy only — never leak the internal `reason` string
              ("app degraded for 3 ticks", "machine unhealthy", etc.)
              to users. The pill in the sidebar already shows the
              status atom; the banner is the friendly explanation. --%>
        <div
          :if={@status not in [:running, :no_machine]}
          class={[
            "px-6 py-3 border-b border-base-content/10 text-sm",
            status_banner_class(@status)
          ]}
          role="status"
        >
          {status_banner_title(@status)}
        </div>

        <div class="max-w-4xl mx-auto px-6 sm:px-10 pt-12 pb-24">
          <%= if @selected do %>
            <.page_detail
              harness={@harness}
              selected={@selected}
              rendered={@rendered}
              outgoing_links={@outgoing_links}
              backlinks={@backlinks}
            />
          <% else %>
            <div class="flex items-baseline justify-between mb-6">
              <div>
                <h1 class="display text-3xl tracking-tight">Pages</h1>
                <p class="text-sm opacity-60 mt-1">
                  What this brain remembers.
                </p>
              </div>
              <button
                phx-click="refresh"
                class="text-xs opacity-60 hover:opacity-100 transition-opacity"
              >
                Refresh
              </button>
            </div>

            <%= cond do %>
              <% @load_error -> %>
                <.error_panel reason={@load_error} />
              <% @pages == [] -> %>
                <.empty_state />
              <% true -> %>
                <ul class="flex flex-col gap-3">
                  <%= for page <- @pages do %>
                    <.page_row harness={@harness} page={page} />
                  <% end %>
                </ul>
            <% end %>
          <% end %>
        </div>
      </main>
    </div>
    """
  end

  attr :harness, :map, required: true
  attr :page, :map, required: true

  defp page_row(assigns) do
    assigns =
      assign(assigns, :group, group_label_for_slug(assigns.page.slug))

    ~H"""
    <li class="p-4 rounded-lg border border-base-content/10 bg-base-200/30 hover:bg-base-200/60 transition-colors">
      <.link
        patch={~p"/workspace/harnesses/#{@harness.id}/records/#{Path.split(@page.slug)}"}
        class="block"
      >
        <div class="flex items-baseline gap-2 flex-wrap">
          <p class="font-medium">{@page.title}</p>
          <span
            :if={@group}
            class="text-[10px] px-1.5 py-0.5 rounded bg-base-content/10 text-base-content/65"
          >
            {@group}
          </span>
          <span
            :if={@page.type && @page.type != "note"}
            class="text-[10px] px-1.5 py-0.5 rounded bg-base-content/10 text-base-content/65"
          >
            {@page.type}
          </span>
        </div>
        <p class="text-xs opacity-60 mt-1 truncate">{@page.slug}</p>
        <p :if={@page.updated_at} class="text-xs opacity-60 mt-1">
          Updated {format_relative_time(@page.updated_at)}
        </p>
      </.link>
    </li>
    """
  end

  defp group_label_for_slug(slug) do
    case Path.dirname(slug) do
      "." -> nil
      dir -> directory_label(dir)
    end
  end

  attr :harness, :map, required: true
  attr :selected, :map, required: true
  attr :rendered, :any, required: true
  attr :outgoing_links, :list, required: true
  attr :backlinks, :list, required: true

  defp page_detail(assigns) do
    ~H"""
    <div class="mb-6">
      <.link
        patch={~p"/workspace/harnesses/#{@harness.id}/records"}
        class="text-xs opacity-60 hover:opacity-100 transition-opacity"
      >
        ← All pages
      </.link>
    </div>

    <header class="mb-4">
      <p class="text-xs text-base-content/55 truncate">{@selected.slug}</p>
      <h1 class="display text-3xl tracking-tight mt-1">{@selected.title}</h1>
      <div
        :if={@selected.type || @selected.tags != []}
        class="mt-2 flex flex-wrap items-center gap-1.5"
      >
        <span
          :if={@selected.type}
          class="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-base-content/10 text-base-content/80"
        >
          {@selected.type}
        </span>
        <span
          :for={tag <- @selected.tags}
          class="inline-flex items-center px-2 py-0.5 rounded-full text-xs bg-base-content/5 text-base-content/65"
        >
          #{tag}
        </span>
      </div>
    </header>

    <.frontmatter_panel
      :if={map_size(@selected.frontmatter) > 0}
      frontmatter={@selected.frontmatter}
    />

    <div class="chat-prose prose max-w-none">{@rendered}</div>

    <.timeline_panel
      :if={@selected.timeline_rendered}
      rendered={@selected.timeline_rendered}
    />

    <.outgoing_links_panel
      :if={@outgoing_links != []}
      harness={@harness}
      links={@outgoing_links}
    />

    <.backlinks_panel
      :if={@backlinks != []}
      harness={@harness}
      backlinks={@backlinks}
    />
    """
  end

  # Render the page's YAML frontmatter as a key→value list. Shows the
  # structured metadata gbrain parsed off the page (date, body, status,
  # source URLs, custom keys) without us hard-coding which keys to
  # display. Keys are sorted for stable order across renders; values
  # render as plain text (URLs auto-link via the prose stylesheet
  # downstream, but we keep this surface intentionally austere — the
  # body is the content, this is the metadata).
  attr :frontmatter, :map, required: true

  defp frontmatter_panel(assigns) do
    ~H"""
    <section class="mb-8" aria-labelledby="frontmatter">
      <h2
        id="frontmatter"
        class="sr-only"
      >
        Page metadata
      </h2>
      <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm border-l-2 border-base-content/15 pl-4">
        <%= for {key, value} <- Enum.sort(@frontmatter) do %>
          <dt class="text-base-content/55 tracking-tight">{key}</dt>
          <dd class="text-base-content/85 break-words">{format_frontmatter_value(value)}</dd>
        <% end %>
      </dl>
    </section>
    """
  end

  # Coerce frontmatter values into a displayable string. YAML decoding
  # surfaces strings, numbers, booleans, lists, and nested maps; the
  # display is intentionally lossy (a deep object collapses to inspect
  # form) — the page body is the source of truth, this surface is for
  # scannable metadata.
  defp format_frontmatter_value(v) when is_binary(v), do: v
  defp format_frontmatter_value(v) when is_number(v) or is_boolean(v), do: to_string(v)

  defp format_frontmatter_value(v) when is_list(v),
    do: Enum.map_join(v, ", ", &format_frontmatter_value/1)

  defp format_frontmatter_value(nil), do: "—"
  defp format_frontmatter_value(other), do: inspect(other)

  # Timeline section — the append-only evidence trail upstream gbrain
  # splits off at the `<!-- timeline -->` sentinel. Rendered separately
  # from compiled_truth so the visual hierarchy reflects the model:
  # current best understanding above, history below.
  attr :rendered, :any, required: true

  defp timeline_panel(assigns) do
    ~H"""
    <section class="mt-10 pt-6 border-t border-base-content/10" aria-labelledby="timeline-heading">
      <h2
        id="timeline-heading"
        class="text-xs uppercase tracking-wider text-base-content/55 font-medium mb-3"
      >
        Timeline
      </h2>
      <div class="chat-prose prose max-w-none text-sm">{@rendered}</div>
    </section>
    """
  end

  attr :harness, :map, required: true
  attr :links, :list, required: true

  defp outgoing_links_panel(assigns) do
    ~H"""
    <section class="mt-12 pt-6 border-t border-base-content/10" aria-labelledby="outgoing-links">
      <h2
        id="outgoing-links"
        class="text-xs uppercase tracking-wider text-base-content/55 font-medium"
      >
        Links from this page
      </h2>
      <ul class="mt-3 flex flex-wrap gap-2">
        <li :for={target <- @links}>
          <.link
            patch={~p"/workspace/harnesses/#{@harness.id}/records/#{Path.split(target)}"}
            class="inline-flex items-center px-2.5 py-1 rounded-full bg-base-content/5 hover:bg-base-content/10 text-xs transition-colors"
          >
            {target}
          </.link>
        </li>
      </ul>
    </section>
    """
  end

  attr :harness, :map, required: true
  attr :backlinks, :list, required: true

  defp backlinks_panel(assigns) do
    ~H"""
    <section class="mt-8" aria-labelledby="backlinks">
      <h2 id="backlinks" class="text-xs uppercase tracking-wider text-base-content/55 font-medium">
        Linked from
      </h2>
      <ul class="mt-3 divide-y divide-base-content/10 border-y border-base-content/10">
        <li :for={bl <- @backlinks} class="py-3">
          <.link
            patch={~p"/workspace/harnesses/#{@harness.id}/records/#{Path.split(bl.slug)}"}
            class="block group"
          >
            <div class="text-sm font-medium group-hover:text-primary transition-colors">
              {bl.title}
            </div>
            <div class="text-xs text-base-content/55 mt-0.5">{bl.slug}</div>
            <p :if={bl.excerpt != ""} class="text-sm text-base-content/70 mt-1 line-clamp-2">
              {bl.excerpt}
            </p>
          </.link>
        </li>
      </ul>
    </section>
    """
  end

  defp empty_state(assigns) do
    ~H"""
    <div class="rounded-lg border border-base-content/10 bg-base-200/30 p-6">
      <p class="font-medium">No pages yet.</p>
      <p class="text-sm opacity-70 mt-2 leading-relaxed">
        A brain holds what you and your agents know — people, companies,
        concepts, meetings, ideas — as cross-linked markdown pages.
        They'll show up here as content gets added.
      </p>
    </div>
    """
  end

  attr :reason, :any, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="p-4 rounded-lg border border-warning/30 bg-warning/5 text-sm">
      <p class="font-medium">Couldn't load pages.</p>
      <p class="opacity-70 mt-1">{@reason}</p>
    </div>
    """
  end

  defp status_banner_class(:degraded), do: "bg-warning/10 text-warning-content"
  defp status_banner_class(:unreachable), do: "bg-error/10 text-error"
  defp status_banner_class(_), do: "bg-base-content/5"

  defp status_banner_title(:degraded),
    do: "Some agents may have trouble reaching this brain right now. We're checking on it."

  defp status_banner_title(:unreachable),
    do: "This brain is offline. Reconnect or contact support if it stays this way."

  defp status_banner_title(:provisioning), do: "Setting up your brain…"
  defp status_banner_title(:upgrading), do: "Updating your brain to a new version…"
  defp status_banner_title(:starting), do: "Starting up…"
  defp status_banner_title(_), do: "Working on it…"
end
