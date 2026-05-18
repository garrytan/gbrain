defmodule GBrainWeb.Internal.PlateLive do
  @moduledoc """
  Detail view for a single press plate at
  `/branding/plates/:ts/:slug`.

  Renders the full-resolution image alongside the metadata recorded
  when the proof was struck (subject prompt, model, size, quality,
  byte size, content hash). The destructive action surfaces here
  rather than on the gallery row — see `docs/confirmation.md` for
  the page-based confirmation pattern; this page links to
  `/branding/plates/:ts/:slug/confirmation` rather than wiring up a
  `data-turbo-confirm` modal.

  Missing plates render a small 404-style panel instead of bouncing
  to a flash; the URL is share-able, and "this plate's been
  deleted" is a reasonable destination state.
  """

  use GBrainWeb, :live_view

  alias GBrain.Branding.{Plate, PlateStore}

  @impl true
  def mount(%{"ts" => ts, "slug" => slug}, _session, socket) do
    socket =
      socket
      |> assign(:ts, ts)
      |> assign(:slug, slug)
      |> assign(:page_title, "Plate: #{slug}")
      |> load_plate(ts, slug)

    {:ok, socket}
  end

  defp load_plate(socket, ts, slug) do
    meta_key = PlateStore.plate_key(ts, slug, "meta.json")

    case PlateStore.get(meta_key) do
      {:ok, body} ->
        case Jason.decode(body) do
          {:ok, meta} ->
            socket
            |> assign(:plate, Plate.from_meta(meta))
            |> assign(:not_found?, false)

          _ ->
            assign(socket, plate: nil, not_found?: true)
        end

      _ ->
        assign(socket, plate: nil, not_found?: true)
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh">
      <header class="max-w-5xl mx-auto px-6 sm:px-10 pt-10 flex items-baseline justify-between gap-6">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60 rise rise-1">
          <.link
            navigate={~p"/branding/plates"}
            class="hover:opacity-100 transition-opacity underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/70"
          >
            Plate book
          </.link>
          <span class="opacity-40 mx-1.5">/</span>
          <span class="opacity-90">{@slug}</span>
        </p>
        <.link
          navigate={~p"/branding/plates/new"}
          class="text-sm opacity-60 hover:opacity-100 transition-opacity underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/70 rise rise-1"
        >
          Pull a new proof
        </.link>
      </header>

      <%= if @not_found? do %>
        <.not_found_panel ts={@ts} slug={@slug} />
      <% else %>
        <.detail_view plate={@plate} ts={@ts} slug={@slug} />
      <% end %>
    </div>
    """
  end

  attr :plate, :map, required: true
  attr :ts, :string, required: true
  attr :slug, :string, required: true

  defp detail_view(assigns) do
    ~H"""
    <main id="main-content" class="max-w-5xl mx-auto px-6 sm:px-10 pt-12 pb-24">
      <section class="rise rise-2">
        <h1 class="display display-xl text-4xl md:text-6xl leading-[0.95] max-w-3xl">
          {@plate.subject || @plate.slug}<span class="display-italic">.</span>
        </h1>
        <p class="mt-5 text-sm font-mono opacity-50 tracking-tight">
          {pretty_ts(@plate.ts)} · {@plate.slug}
        </p>
      </section>

      <figure class="mt-10 rise rise-3">
        <div class="rounded-lg p-3 shadow-[0_20px_60px_-30px_rgba(26,22,17,0.35)]">
          <img
            src={Plate.proxy_path(@plate, "1024x1024.png")}
            alt={@plate.subject || @plate.slug}
            class="block w-full rounded"
          />
        </div>
      </figure>

      <section class="mt-12 rise rise-4 grid md:grid-cols-2 gap-x-12 gap-y-10">
        <div>
          <p class="text-xs tracking-[0.2em] uppercase opacity-60 mb-3">Pressmark</p>
          <div class="paper-rule" aria-hidden="true"></div>
          <dl class="text-sm leading-relaxed mt-3 space-y-2">
            <.meta_row label="Press">
              {@plate.model || "—"}
            </.meta_row>
            <.meta_row label="Plate">
              {@plate.size || "—"}
            </.meta_row>
            <.meta_row label="Grade">
              {@plate.quality || "—"}
            </.meta_row>
            <.meta_row label="Ink">
              {@plate.ink || "—"}
            </.meta_row>
            <.meta_row label="Bytes">
              {format_bytes(@plate.bytes)}
            </.meta_row>
            <.meta_row label="SHA-256">
              <code class="font-mono text-[11px] opacity-80">
                {String.slice(@plate.sha256 || "—", 0..15)}…
              </code>
            </.meta_row>
          </dl>
        </div>

        <div>
          <p class="text-xs tracking-[0.2em] uppercase opacity-60 mb-3">Public URLs</p>
          <div class="paper-rule" aria-hidden="true"></div>
          <ul class="text-sm leading-relaxed mt-3 space-y-2">
            <li :for={variant <- ~w(original.png 1200x630.png 1024x1024.png 640x640.png 300x300.png)}>
              <.link
                href={Plate.proxy_path(@plate, variant)}
                target="_blank"
                rel="noopener"
                class="inline-flex items-baseline gap-2 hover:text-primary transition-colors"
              >
                <span class="font-mono text-[12px] opacity-80">{variant}</span>
                <span class="text-[10px] opacity-50 italic">↗</span>
              </.link>
            </li>
          </ul>
        </div>
      </section>

      <section :if={@plate.preamble} class="mt-12 rise rise-5">
        <details>
          <summary class="cursor-pointer inline-flex items-center gap-2 text-xs tracking-[0.2em] uppercase opacity-60 hover:opacity-100 transition-opacity list-none [&::-webkit-details-marker]:hidden">
            <span class="transition-transform group-open:rotate-90" aria-hidden="true">›</span>
            <span>Style preamble as sent</span>
          </summary>
          <pre class="mt-3 p-4 rounded-md bg-base-200/50 border border-base-content/10 whitespace-pre-wrap font-mono text-[12px] leading-relaxed text-base-content/80"><%= @plate.preamble %></pre>
        </details>
      </section>

      <section class="mt-16 rise rise-5">
        <p class="text-xs tracking-[0.2em] uppercase opacity-70 text-error mb-3">Danger zone</p>
        <div class="paper-rule" aria-hidden="true"></div>
        <div class="mt-5 flex flex-wrap items-baseline justify-between gap-4">
          <p class="text-sm italic opacity-65 max-w-prose">
            Retiring a plate moves its files into
            <code class="font-mono text-[12px] not-italic">_archived/</code>
            in the bucket — they're out of the gallery and any marketing URL but recoverable by hand for a while.
          </p>
          <.link
            href={"/branding/plates/#{@ts}/#{@slug}/confirmation"}
            class="inline-flex items-center justify-center gap-2 min-h-[44px] px-5 rounded-full border border-error/40 text-error hover:bg-error/10 text-sm tracking-[0.16em] uppercase transition-colors"
          >
            Retire this plate
          </.link>
        </div>
      </section>
    </main>
    """
  end

  attr :label, :string, required: true
  slot :inner_block, required: true

  defp meta_row(assigns) do
    ~H"""
    <div class="flex items-baseline justify-between gap-4">
      <dt class="text-[11px] tracking-[0.16em] uppercase opacity-55">{@label}</dt>
      <dd class="font-mono text-[13px]">{render_slot(@inner_block)}</dd>
    </div>
    """
  end

  attr :ts, :string, required: true
  attr :slug, :string, required: true

  defp not_found_panel(assigns) do
    ~H"""
    <main id="main-content" class="max-w-3xl mx-auto px-6 sm:px-10 pt-24 pb-24 text-center">
      <span aria-hidden="true" class="ornament text-3xl opacity-70">✥</span>
      <h1 class="display text-4xl md:text-5xl mt-4 leading-tight">No such plate.</h1>
      <p class="mt-4 text-base-content/70 max-w-prose mx-auto leading-relaxed">
        The plate at <code class="font-mono text-[12px]">{@ts}/{@slug}</code>
        either was retired or never made it to the bucket. The gallery has the current list.
      </p>
      <.link
        navigate={~p"/branding/plates"}
        class="mt-8 inline-flex items-center justify-center gap-2 min-h-[44px] px-6 rounded-full border border-base-content/25 hover:border-base-content/70 hover:bg-base-content/5 text-sm tracking-[0.16em] uppercase transition-colors"
      >
        Back to the plate book
      </.link>
    </main>
    """
  end

  defp pretty_ts(
         <<y::binary-size(4), m::binary-size(2), d::binary-size(2), "T", hh::binary-size(2),
           mm::binary-size(2), _rest::binary>>
       ) do
    "#{y}-#{m}-#{d} #{hh}:#{mm} UTC"
  end

  defp pretty_ts(other), do: other

  defp format_bytes(nil), do: "—"

  defp format_bytes(n) when is_integer(n) and n < 1024,
    do: "#{n} B"

  defp format_bytes(n) when is_integer(n) and n < 1024 * 1024,
    do: "#{Float.round(n / 1024, 1)} kB"

  defp format_bytes(n) when is_integer(n),
    do: "#{Float.round(n / 1024 / 1024, 2)} MB"
end
