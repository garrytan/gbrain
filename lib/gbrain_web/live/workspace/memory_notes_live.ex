defmodule GBrainWeb.Workspace.MemoryNotesLive do
  @moduledoc """
  Browse a brain. Two-column layout: directory-grouped sidebar of pages
  on the left, the selected page's markdown body + its outgoing links on
  the right.

  Pages live under typed directories upstream — `people/`, `companies/`,
  `concepts/`, `meetings/`, `ideas/`, etc. The slug is `directory/page-name`
  (or `directory/sub/page-name` for two-level dirs like `media/articles/`).
  We group by the slug's `Path.dirname/1`; bare top-level pages land in a
  "Top-level" group.

  External-token mint UI lives on `MemoryConnectionsLive`.
  """

  use GBrainWeb, :live_view

  alias GBrain.Memories
  alias GBrainWeb.Workspace.MemoryAccess
  import GBrainWeb.Workspace.MemorySidebar.Components

  @impl true
  def mount(%{"memory_id" => memory_id}, _session, socket) do
    case MemoryAccess.authorize(socket.assigns[:current_user], memory_id) do
      {:redirect, path, msg} ->
        {:ok, socket |> put_flash(:error, msg) |> redirect(to: path)}

      {:ok, memory, org} ->
        if connected?(socket) and memory.machine_id do
          Phoenix.PubSub.subscribe(GBrain.PubSub, GBrain.Machines.health_topic(memory.machine_id))
        end

        {:ok,
         socket
         |> assign(:page_title, "#{memory.name} — Pages")
         |> assign(:user, socket.assigns[:current_user])
         |> assign(:memory, memory)
         |> assign(:org, org)
         |> assign(:selected, nil)
         |> assign(:rendered, nil)
         |> assign(:outgoing_links, [])
         |> assign(:backlinks, [])
         |> assign(:upload_results, [])
         |> assign(:status, Memories.derive_status(memory))
         |> allow_upload(:files,
           accept: ~w(.md .markdown .txt),
           # Cap matches the brain runtime's postgres pool size
           # (DEFAULT_POOL_SIZE_FALLBACK = 10 upstream). Beyond that the
           # brain serializes at the pool, locking other ops; better to
           # surface a clear "too many files" rejection in the UI.
           max_entries: 10,
           max_file_size: 5_000_000,
           auto_upload: true,
           progress: &handle_progress/3
         )
         |> load_pages()}
    end
  end

  @impl true
  def handle_info({:health_change, _derived}, socket) do
    {:noreply, assign(socket, :status, Memories.derive_status(socket.assigns.memory))}
  end

  @impl true
  def handle_event("validate_upload", _params, socket) do
    # Phx LiveView calls this on every drop / file pick; presence-only —
    # the upload entries are already on the socket.
    {:noreply, socket}
  end

  def handle_event("cancel_upload", %{"ref" => ref}, socket) do
    {:noreply, cancel_upload(socket, :files, ref)}
  end

  # Fires for every progress tick. When an entry hits 100% we consume
  # it on the spot — no intermediate "Save" button. Drop = saved.
  defp handle_progress(:files, entry, socket) do
    if entry.done? do
      memory = socket.assigns.memory

      result =
        consume_uploaded_entry(socket, entry, fn %{path: path} ->
          name = entry.client_name
          slug = Memories.slug_for_upload(name)

          outcome =
            case File.read(path) do
              {:ok, bytes} ->
                case Memories.put_page(memory, slug, bytes) do
                  {:ok, _} -> %{name: name, slug: slug, status: :ok}
                  {:error, reason} -> %{name: name, slug: nil, status: {:error, reason}}
                end

              {:error, reason} ->
                %{name: name, slug: nil, status: {:error, {:read_failed, reason}}}
            end

          {:ok, outcome}
        end)

      socket =
        socket
        |> update(:upload_results, &[result | &1])
        |> load_pages()
        |> put_flash(
          (match?(%{status: :ok}, result) && :info) || :error,
          flash_message(result)
        )

      {:noreply, socket}
    else
      {:noreply, socket}
    end
  end

  defp flash_message(%{status: :ok, name: name, slug: slug}),
    do: "Saved #{name} → #{slug}"

  defp flash_message(%{status: {:error, {:tool_error, %{message: msg}}}, name: name})
       when is_binary(msg),
       do: "Failed to save #{name}: #{msg}"

  defp flash_message(%{status: {:error, {:tool_error, %{error: err}}}, name: name})
       when is_binary(err),
       do: "Failed to save #{name}: #{err}"

  defp flash_message(%{status: {:error, {:mcp_http_error, status, _}}, name: name}),
    do: "Failed to save #{name}: brain returned HTTP #{status}"

  defp flash_message(%{status: {:error, {:mcp_request_failed, _}}, name: name}),
    do: "Failed to save #{name}: couldn't reach the brain"

  defp flash_message(%{status: {:error, _}, name: name}),
    do: "Failed to save #{name}"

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
    case Memories.list_pages(socket.assigns.memory, limit: 200) do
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
        socket
        |> assign(:pages, [])
        |> assign(:groups, [])
        |> assign(:load_error, inspect(reason))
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

  # The "leaf" of a slug — `people/jane-doe` → `jane-doe`.
  defp slug_leaf(slug) do
    case Path.basename(slug) do
      "" -> slug
      leaf -> leaf
    end
  end

  defp load_page(socket, slug) do
    case Memories.get_page(socket.assigns.memory, slug) do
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
          case Memories.get_backlinks(socket.assigns.memory, slug) do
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

  defp render_markdown(body) when is_binary(body) do
    case Earmark.as_html(body, compact_output: true) do
      {:ok, html, _} -> Phoenix.HTML.raw(html)
      {:error, html, _} -> Phoenix.HTML.raw(html)
    end
  end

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
  def render(assigns) do
    ~H"""
    <div class="h-dvh flex bg-base-100 text-base-content">
      <.sidebar user={@user} memory={@memory} status={@status} section={:records} />

      <main id="main-content" class="flex-1 min-w-0 overflow-hidden flex flex-col">
        <.mobile_brain_topbar
          user={@user}
          memory={@memory}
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

        <%= if @pages == [] do %>
          <.empty_state
            memory={@memory}
            load_error={@load_error}
            uploads={@uploads}
            upload_results={@upload_results}
          />
        <% else %>
          <div class="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-[20rem_minmax(0,1fr)] divide-x divide-base-content/10">
            <.directory_sidebar
              groups={@groups}
              memory={@memory}
              selected={@selected}
              total={length(@pages)}
            />

            <article class="overflow-y-auto px-6 sm:px-10 py-10">
              <%= if @selected do %>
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
                  memory={@memory}
                  links={@outgoing_links}
                />

                <.backlinks_panel
                  :if={@backlinks != []}
                  memory={@memory}
                  backlinks={@backlinks}
                />
              <% else %>
                <.recent_landing
                  memory={@memory}
                  pages={@pages}
                  uploads={@uploads}
                  upload_results={@upload_results}
                />
              <% end %>
            </article>
          </div>
        <% end %>
      </main>
    </div>
    """
  end

  attr :groups, :list, required: true
  attr :memory, :map, required: true
  attr :selected, :map, default: nil
  attr :total, :integer, required: true

  defp directory_sidebar(assigns) do
    ~H"""
    <aside class="overflow-y-auto">
      <div class="px-5 py-4 border-b border-base-content/10">
        <h2 class="text-sm font-medium tracking-tight">Pages</h2>
        <p class="text-xs text-base-content/55 mt-0.5">{@total} total</p>
        <form
          method="get"
          action={~p"/workspace/brains/#{@memory.id}/search"}
          role="search"
          class="mt-3"
        >
          <label for="brain-pages-search" class="sr-only">Search this brain</label>
          <input
            id="brain-pages-search"
            type="search"
            name="q"
            placeholder="Search…"
            autocomplete="off"
            spellcheck="false"
            class="block w-full rounded border border-base-content/15 bg-base-100 px-2.5 py-1.5 text-sm focus:border-base-content/55 focus:outline-none focus:ring-1 focus:ring-base-content/20 transition-colors"
          />
        </form>
      </div>
      <nav class="py-2">
        <section :for={group <- @groups} class="px-3 py-2">
          <h3 class="text-[11px] uppercase tracking-wider text-base-content/55 font-medium px-2 mb-1">
            {group.label}
            <span class="text-base-content/40">{group.count}</span>
          </h3>
          <ul>
            <li :for={page <- group.pages}>
              <.link
                patch={~p"/workspace/brains/#{@memory.id}/records/#{Path.split(page.slug)}"}
                class={[
                  "block px-2 py-1.5 rounded transition-colors hover:bg-base-content/5",
                  @selected && @selected.slug == page.slug && "bg-base-content/10"
                ]}
              >
                <div class="text-sm truncate">{page.title}</div>
                <div class="text-xs text-base-content/50 truncate">{slug_leaf(page.slug)}</div>
              </.link>
            </li>
          </ul>
        </section>
      </nav>
    </aside>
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

  attr :memory, :map, required: true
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
            patch={~p"/workspace/brains/#{@memory.id}/records/#{Path.split(target)}"}
            class="inline-flex items-center px-2.5 py-1 rounded-full bg-base-content/5 hover:bg-base-content/10 text-xs transition-colors"
          >
            {target}
          </.link>
        </li>
      </ul>
    </section>
    """
  end

  attr :memory, :map, required: true
  attr :pages, :list, required: true
  attr :uploads, :map, required: true
  attr :upload_results, :list, required: true

  defp recent_landing(assigns) do
    # Pages come in upstream-sorted by updated_at desc (list_pages
    # default). Take the top N for the landing view; if there are
    # fewer pages than that, show all of them.
    assigns = assign(assigns, :recent, Enum.take(assigns.pages, 12))

    ~H"""
    <header class="mb-6">
      <p class="text-sm text-base-content/55">Brain</p>
      <h1 class="display text-3xl tracking-tight mt-1">{@memory.name}</h1>
    </header>

    <.upload_panel memory={@memory} uploads={@uploads} upload_results={@upload_results} compact />

    <section :if={@recent != []} aria-labelledby="recent-updates" class="mt-12">
      <h2
        id="recent-updates"
        class="text-xs uppercase tracking-wider text-base-content/55 font-medium"
      >
        Recently updated
      </h2>
      <ul class="mt-3 divide-y divide-base-content/10 border-y border-base-content/10">
        <li :for={page <- @recent} class="py-3">
          <.link
            patch={~p"/workspace/brains/#{@memory.id}/records/#{Path.split(page.slug)}"}
            class="flex items-baseline justify-between gap-4 group"
          >
            <div class="min-w-0">
              <div class="text-sm font-medium group-hover:text-primary transition-colors truncate">
                {page.title}
              </div>
              <div class="text-xs text-base-content/55 truncate mt-0.5">{page.slug}</div>
            </div>
            <div :if={page.updated_at} class="text-xs text-base-content/45 shrink-0">
              {format_relative_time(page.updated_at)}
            </div>
          </.link>
        </li>
      </ul>
    </section>
    """
  end

  attr :memory, :map, required: true
  attr :uploads, :map, required: true
  attr :upload_results, :list, default: []
  attr :compact, :boolean, default: false

  defp upload_panel(assigns) do
    ~H"""
    <section aria-labelledby="upload-heading">
      <h2
        :if={!@compact}
        id="upload-heading"
        class="display text-2xl tracking-tight"
      >
        Upload to the brain
      </h2>
      <h2
        :if={@compact}
        id="upload-heading"
        class="text-xs uppercase tracking-wider text-base-content/55 font-medium"
      >
        Add to this brain
      </h2>
      <p :if={!@compact} class="mt-2 text-base-content/65 text-sm">
        Drop markdown or text files here. They land in this brain's
        <code class="text-xs">inbox/</code>
        for you (or a connected agent) to triage and enrich later.
      </p>

      <form
        id="brain-upload-form"
        phx-change="validate_upload"
        class={["mt-4", @compact && "mt-2"]}
      >
        <label
          for={@uploads.files.ref}
          phx-drop-target={@uploads.files.ref}
          class={[
            "flex flex-col items-center justify-center text-center",
            "border-2 border-dashed border-base-content/20 rounded-lg",
            "px-6 py-8 cursor-pointer",
            "hover:border-base-content/40 hover:bg-base-content/[0.02] transition-colors"
          ]}
        >
          <.live_file_input upload={@uploads.files} class="sr-only" />
          <p class="text-sm font-medium">Drop files or click to choose</p>
          <p class="text-xs text-base-content/55 mt-1">
            <code class="text-xs">.md</code> · <code class="text-xs">.txt</code> · up to 5MB each
          </p>
        </label>

        <%!-- In-flight entries (queued + uploading + errored) --%>
        <ul :if={@uploads.files.entries != []} class="mt-3 space-y-2">
          <li
            :for={entry <- @uploads.files.entries}
            class="flex items-center justify-between gap-3 text-sm"
          >
            <div class="min-w-0 flex-1">
              <div class="truncate">{entry.client_name}</div>
              <div
                class="h-1 mt-1 rounded bg-base-content/10 overflow-hidden"
                role="progressbar"
                aria-valuenow={entry.progress}
              >
                <div class="h-full bg-base-content/60" style={"width: #{entry.progress}%"}></div>
              </div>
              <p
                :for={err <- upload_errors(@uploads.files, entry)}
                class="text-xs text-error mt-1"
              >
                {error_to_string(err)}
              </p>
            </div>
            <button
              type="button"
              phx-click="cancel_upload"
              phx-value-ref={entry.ref}
              class="text-xs text-base-content/55 hover:text-error transition-colors"
              aria-label={"Cancel upload of #{entry.client_name}"}
            >
              Cancel
            </button>
          </li>
        </ul>

        <%!-- Results from the last save (success / per-file error) --%>
        <ul :if={@upload_results != []} class="mt-3 space-y-1 text-xs">
          <li
            :for={r <- @upload_results}
            class={[
              "flex items-center gap-2",
              match?(%{status: :ok}, r) && "text-base-content/65",
              match?(%{status: {:error, _}}, r) && "text-error"
            ]}
          >
            <span class="font-medium">{r.name}</span>
            <span :if={match?(%{status: :ok}, r)}>→ {r.slug}</span>
            <span :if={match?(%{status: {:error, _}}, r)}>
              failed: {format_upload_error(r.status)}
            </span>
          </li>
        </ul>
      </form>

      <p :if={!@compact} class="mt-6 text-xs text-base-content/55">
        Or
        <.link
          navigate={~p"/workspace/brains/#{@memory.id}/access"}
          class="underline underline-offset-4 hover:text-base-content"
        >
          connect an agent
        </.link>
        — Claude Desktop, ChatGPT, or your own claw — to write here over MCP.
      </p>
    </section>
    """
  end

  defp error_to_string(:too_large), do: "File is too large (5MB max)."
  defp error_to_string(:too_many_files), do: "Too many files at once (20 max)."

  defp error_to_string(:not_accepted),
    do: "We can't ingest that file type — try .md or .txt."

  defp error_to_string(other), do: to_string(other)

  defp format_upload_error({:error, {:read_failed, reason}}),
    do: "couldn't read file (#{inspect(reason)})"

  defp format_upload_error({:error, reason}), do: inspect(reason)
  defp format_upload_error(_), do: "unknown error"

  attr :memory, :map, required: true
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
            patch={~p"/workspace/brains/#{@memory.id}/records/#{Path.split(bl.slug)}"}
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

  attr :memory, :map, required: true
  attr :uploads, :map, required: true
  attr :upload_results, :list, default: []
  attr :load_error, :string, default: nil

  defp empty_state(assigns) do
    ~H"""
    <div class="flex-1 overflow-y-auto">
      <div class="max-w-2xl mx-auto px-6 sm:px-8 py-12 md:py-16">
        <header class="mb-8 text-center">
          <p class="display text-2xl tracking-tight">Nothing here yet.</p>
          <p class="mt-3 text-base-content/65 text-sm">
            A brain holds what you and your agents know — people, companies,
            concepts, meetings, ideas — as cross-linked markdown pages.
            They'll show up here, organized by type, as content gets added.
          </p>
          <p :if={@load_error} class="mt-3 text-error text-xs">
            Couldn't load pages: {@load_error}
          </p>
        </header>

        <.upload_panel
          memory={@memory}
          uploads={@uploads}
          upload_results={@upload_results}
        />
      </div>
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
