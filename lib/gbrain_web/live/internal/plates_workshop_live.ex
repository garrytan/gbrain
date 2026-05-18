defmodule GBrainWeb.Internal.PlatesWorkshopLive do
  @moduledoc """
  Internal-only workshop at `/branding/plates/new` for iterating on
  the brand sketch style.

  Two text inputs (style preamble + subject prompt), one Generate
  button, an async-rendered image, and a download link. Successful
  plates are uploaded to the shared Tigris press-plates bucket so
  they survive refresh, deploys, and cross-environment use. Once
  the preamble lands somewhere we like, we'll bake it into
  `GBrain.Branding.ImageGenerator.default_preamble/0`.

  ## Gating

  Mounted in every environment but gated to signed-in `@overton.xyz`
  users via `GBrainWeb.Auth.OvertonOnly`. Anyone else gets a 404
  from the HTTP pipeline (`:require_overton`). The `live_session`
  re-checks via the `on_mount/4` hook so sessions that lose
  standing mid-flight are dropped.

  ## Async

  `Req.request/1` to OpenAI runs 20 to 90s at quality=high. We use
  `start_async/3` so the LiveView stays interactive (you can edit
  the preamble while a render is in flight). `handle_async/3`
  drops the bytes into an `AsyncResult` the template renders via
  `<.async_result>`.

  Once OpenAI returns, the bytes are immediately shown via a data
  URL (no waiting on the upload), and a second `start_async`
  uploads the original + meta.json to the bucket. The history
  thumbnail uses the proxy URL so it survives a refresh.

  While loading, a `Process.send_after(self(), :tick, 1000)` loop
  ticks `:elapsed_seconds` so the UI can show an engraver's-bench
  elapsed counter with a progress hairline.
  """

  use GBrainWeb, :live_view

  alias GBrain.Branding.{ImageGenerator, Plate, PlateStore}
  alias Phoenix.LiveView.AsyncResult

  # Plate of verbs that rotate while a render is in flight. Each
  # one holds for ~6 seconds so the user feels the work moving
  # without watching a slot machine.
  @verbs [
    "Preparing the copperplate",
    "Inking the burin",
    "Setting the composition",
    "Cross-hatching the shadows",
    "Working the burnisher",
    "Pulling the first proof",
    "Inspecting the impression"
  ]

  # Expected lower / upper time bounds (seconds). The progress
  # hairline notches at these positions. We cap drawing at the
  # upper bound so a long render parks at the right edge rather
  # than scrolling off.
  @lower_bound_s 20
  @upper_bound_s 90

  @impl true
  def mount(_params, _session, socket) do
    history = load_history()

    {:ok,
     socket
     |> assign(:page_title, "Brand workshop")
     |> assign(:preamble, ImageGenerator.default_preamble())
     |> assign(:subject, "")
     |> assign(:size, "1536x1024")
     |> assign(:ink, "dark")
     |> assign(:result, AsyncResult.ok(nil))
     |> assign(:history, history)
     |> assign(:elapsed_seconds, 0)}
  end

  # Bucket-backed history. Returns a list of small maps (not Plate
  # structs) shaped for the gallery thumbnail: subject + proxy URL.
  # Bucket round-trips are cheap (~20 GETs at 100ms each = 2s ceiling
  # on a cold mount, usually well under), and the LV only mounts once
  # per session, so we don't background this. If the bucket is
  # unreachable we render with an empty history rather than crashing
  # the page.
  defp load_history do
    case PlateStore.list_plates(limit: 24) do
      {:ok, plates} -> Enum.map(plates, &history_entry/1)
      _ -> []
    end
  end

  defp history_entry(%Plate{} = plate) do
    %{
      ts: plate.ts,
      slug: plate.slug,
      subject: plate.subject || plate.slug,
      proxy_path: Plate.proxy_path(plate, "640x640.png"),
      detail_path: "/branding/plates/#{plate.ts}/#{plate.slug}"
    }
  end

  @impl true
  def handle_event("form-change", params, socket) do
    {:noreply,
     socket
     |> assign(:preamble, Map.get(params, "preamble", socket.assigns.preamble))
     |> assign(:subject, Map.get(params, "subject", socket.assigns.subject))
     |> assign(:size, Map.get(params, "size", socket.assigns.size))
     |> assign(:ink, Map.get(params, "ink", socket.assigns.ink))}
  end

  @impl true
  def handle_event("generate", _params, socket) do
    subject = String.trim(socket.assigns.subject)
    preamble = socket.assigns.preamble
    size = socket.assigns.size
    ink = ink_atom(socket.assigns.ink)

    cond do
      subject == "" ->
        {:noreply, put_flash(socket, :error, "Type a subject prompt first.")}

      true ->
        Process.send_after(self(), :tick, 1000)

        {:noreply,
         socket
         |> clear_flash()
         |> assign(:result, AsyncResult.loading())
         |> assign(:elapsed_seconds, 0)
         |> start_async(:generate, fn ->
           ImageGenerator.generate(subject, preamble: preamble, size: size, ink: ink)
         end)}
    end
  end

  @impl true
  def handle_event("reset-preamble", _params, socket) do
    {:noreply, assign(socket, :preamble, ImageGenerator.default_preamble())}
  end

  defp ink_atom("light"), do: :light
  defp ink_atom(_), do: :dark

  @impl true
  def handle_info(:tick, socket) do
    cond do
      socket.assigns.result.loading ->
        Process.send_after(self(), :tick, 1000)
        {:noreply, update(socket, :elapsed_seconds, &(&1 + 1))}

      true ->
        {:noreply, socket}
    end
  end

  @impl true
  def handle_async(:generate, {:ok, {:ok, %{} = image}}, socket) do
    image = Map.put(image, :id, System.unique_integer([:positive, :monotonic]))

    ts = PlateStore.timestamp()
    slug = PlateStore.slugify(image.subject)
    image = Map.merge(image, %{ts: ts, slug: slug})

    {:noreply,
     socket
     |> assign(:result, AsyncResult.ok(image))
     |> start_async({:upload, image.id}, fn -> upload_to_bucket(image, ts, slug) end)}
  end

  def handle_async(:generate, {:ok, {:error, reason}}, socket) do
    {:noreply, assign(socket, :result, AsyncResult.failed(socket.assigns.result, reason))}
  end

  def handle_async(:generate, {:exit, reason}, socket) do
    {:noreply,
     assign(socket, :result, AsyncResult.failed(socket.assigns.result, {:crashed, reason}))}
  end

  def handle_async({:upload, _id}, {:ok, {:ok, history_entry}}, socket) do
    {:noreply, update(socket, :history, &[history_entry | &1])}
  end

  def handle_async({:upload, _id}, {:ok, {:error, reason}}, socket) do
    # Upload failed — keep the freshly-generated image visible (it's
    # already on the page via :result) but flash a non-blocking note so
    # the operator knows it won't survive refresh.
    require Logger
    Logger.error("[PlatesWorkshop] bucket upload failed: #{inspect(reason)}")

    {:noreply,
     put_flash(
       socket,
       :error,
       "Plate generated but failed to save to the press-plates bucket."
     )}
  end

  def handle_async({:upload, _id}, {:exit, reason}, socket) do
    require Logger
    Logger.error("[PlatesWorkshop] bucket upload crashed: #{inspect(reason)}")
    {:noreply, socket}
  end

  defp upload_to_bucket(image, ts, slug) do
    orig_key = PlateStore.plate_key(ts, slug, "original.png")
    meta_key = PlateStore.plate_key(ts, slug, "meta.json")
    meta = Plate.build_meta(image, ts, slug)
    meta_json = Jason.encode!(meta)

    with {:ok, _} <-
           PlateStore.put(orig_key, image.bytes,
             content_type: image.mime,
             cache_control: "public, max-age=31536000, immutable"
           ),
         {:ok, _} <-
           PlateStore.put(meta_key, meta_json,
             content_type: "application/json",
             cache_control: "public, max-age=60"
           ) do
      plate = Plate.from_meta(meta)
      {:ok, history_entry(plate)}
    end
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh">
      <header class="max-w-6xl mx-auto px-6 sm:px-10 pt-10 flex items-baseline justify-between">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60 rise rise-1">
          Brand workshop <span class="opacity-40 mx-1.5">/</span>
          <span class="opacity-90">graphics</span>
        </p>
        <%!--
          href, not navigate, because /branding is a regular
          controller route. `navigate` warns + falls back to a full
          page reload, which silently nukes the workshop's in-memory
          history. Bug observed in production logs 2026-05-17.
        --%>
        <.link
          href={~p"/branding"}
          class="text-sm opacity-60 hover:opacity-100 transition-opacity underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/70 rise rise-1"
        >
          Back to brand
        </.link>
      </header>

      <section class="max-w-6xl mx-auto px-6 sm:px-10 pt-12 pb-10">
        <div class="rise rise-2">
          <h1 class="display display-xl text-5xl md:text-7xl leading-[0.95]">
            The plate, <span class="display-italic">struck.</span>
          </h1>
          <p class="mt-6 text-lg text-base-content/70 leading-relaxed max-w-2xl">
            A small atelier for tuning the brand sketch style. Type a subject. Tune the preamble. Pull a proof. Refresh and the plate clears.
          </p>
        </div>
        <div class="mt-10 paper-rule rise rise-3" aria-hidden="true"></div>
      </section>

      <main
        id="main-content"
        class="max-w-6xl mx-auto px-6 sm:px-10 pb-24 grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-12 lg:gap-20"
      >
        <section class="rise rise-3" aria-labelledby="composer-heading">
          <h2 id="composer-heading" class="sr-only">Compose a plate</h2>

          <form phx-change="form-change" phx-submit="generate" class="flex flex-col">
            <.field_block label="Subject" hint_text="what to draw">
              <textarea
                id="subject"
                name="subject"
                rows="3"
                placeholder="A kraken consulting a library by candlelight. An owl operating a brass telescope. A pelican delivering dispatches by penny-farthing."
                class="w-full bg-transparent border-0 outline-none focus:ring-0 px-0 py-3 text-lg leading-relaxed font-display placeholder:text-base-content/35 placeholder:italic resize-y"
                phx-debounce="200"
              ><%= @subject %></textarea>
            </.field_block>

            <fieldset class="mt-10">
              <div class="flex items-baseline justify-between gap-3 mb-3">
                <legend class="text-xs tracking-[0.2em] uppercase opacity-70">Format</legend>
                <span class="text-xs italic opacity-55">model max is 1536 × 1024</span>
              </div>
              <div class="flex flex-wrap gap-2">
                <label :for={size <- ImageGenerator.sizes()} class="cursor-pointer">
                  <input
                    type="radio"
                    name="size"
                    value={size.key}
                    checked={@size == size.key}
                    class="peer sr-only"
                  />
                  <span class={[
                    "inline-flex items-center gap-2 min-h-[40px] px-4 rounded-full",
                    "border border-base-content/15 text-xs",
                    "peer-checked:border-base-content peer-checked:bg-base-content peer-checked:text-base-100",
                    "peer-focus-visible:ring-2 peer-focus-visible:ring-base-content/40",
                    "hover:border-base-content/40 transition-colors"
                  ]}>
                    <span class="tracking-[0.16em] uppercase">{size.label}</span>
                    <span class="font-mono opacity-70 text-[11px]">{size.key}</span>
                  </span>
                </label>
              </div>
              <p class="mt-3 text-xs italic opacity-55 leading-relaxed max-w-prose">
                For 4K projectors, run the PNG through an upscaler after download. Line art upscales cleanly.
                <code class="font-mono not-italic text-[12px]">sips -Z 3072 file.png</code>
                on macOS, or upscayl.org for the prettier path.
              </p>
            </fieldset>

            <fieldset class="mt-8">
              <legend class="text-xs tracking-[0.2em] uppercase opacity-70 mb-3 block">Ink</legend>
              <div class="flex flex-wrap gap-2">
                <label class="cursor-pointer">
                  <input
                    type="radio"
                    name="ink"
                    value="dark"
                    checked={@ink == "dark"}
                    class="peer sr-only"
                  />
                  <span class={[
                    "inline-flex items-center gap-2 min-h-[40px] px-4 rounded-full",
                    "border border-base-content/15 text-xs",
                    "peer-checked:border-base-content peer-checked:bg-base-content peer-checked:text-base-100",
                    "peer-focus-visible:ring-2 peer-focus-visible:ring-base-content/40",
                    "hover:border-base-content/40 transition-colors"
                  ]}>
                    <span
                      aria-hidden="true"
                      class="h-2.5 w-2.5 rounded-full bg-base-content peer-checked:bg-base-100"
                    >
                    </span>
                    <span class="tracking-[0.16em] uppercase">Dark</span>
                    <span class="opacity-60 normal-case tracking-normal italic">on cream</span>
                  </span>
                </label>
                <label class="cursor-pointer">
                  <input
                    type="radio"
                    name="ink"
                    value="light"
                    checked={@ink == "light"}
                    class="peer sr-only"
                  />
                  <span class={[
                    "inline-flex items-center gap-2 min-h-[40px] px-4 rounded-full",
                    "border border-base-content/15 text-xs",
                    "peer-checked:border-base-content peer-checked:bg-base-content peer-checked:text-base-100",
                    "peer-focus-visible:ring-2 peer-focus-visible:ring-base-content/40",
                    "hover:border-base-content/40 transition-colors"
                  ]}>
                    <span
                      aria-hidden="true"
                      class="h-2.5 w-2.5 rounded-full border border-base-content/60 bg-base-100"
                    >
                    </span>
                    <span class="tracking-[0.16em] uppercase">Light</span>
                    <span class="opacity-60 normal-case tracking-normal italic">for dark slides</span>
                  </span>
                </label>
              </div>
            </fieldset>

            <div class="mt-10 flex items-center gap-5">
              <button
                type="submit"
                disabled={@result.loading}
                class={[
                  "inline-flex items-center justify-center gap-2.5 min-h-[44px] px-8 rounded-full",
                  "bg-primary text-primary-content text-sm font-medium tracking-[0.16em] uppercase",
                  "shadow-[0_8px_24px_-12px_rgba(198,86,44,0.45)]",
                  "hover:bg-primary/90 hover:shadow-[0_10px_28px_-12px_rgba(198,86,44,0.55)]",
                  "active:translate-y-px transition-all",
                  "disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none disabled:hover:translate-y-0"
                ]}
              >
                <span aria-hidden="true" class="text-[10px] tracking-normal">◆</span>
                <span>{if @result.loading, do: "Engraving", else: "Pull a proof"}</span>
              </button>
              <span :if={@result.loading} class="text-sm italic text-base-content/55">
                gpt-image-1 at high quality runs 20 to 90 seconds.
              </span>
            </div>

            <details class="mt-12 group">
              <summary class="cursor-pointer list-none [&::-webkit-details-marker]:hidden inline-flex items-center gap-2 text-xs tracking-[0.2em] uppercase opacity-60 hover:opacity-100 transition-opacity">
                <span class="transition-transform group-open:rotate-90" aria-hidden="true">›</span>
                <span>Style preamble</span>
                <span class="opacity-60 normal-case tracking-normal italic text-[11px]">
                  advanced
                </span>
              </summary>

              <div class="mt-6 pl-4 border-l border-base-content/10">
                <div class="flex items-baseline justify-between gap-3 mb-1">
                  <span class="text-xs tracking-[0.2em] uppercase opacity-60">Preamble</span>
                  <button
                    type="button"
                    phx-click="reset-preamble"
                    class="text-xs italic opacity-60 hover:opacity-100 underline underline-offset-2 decoration-base-content/25 hover:decoration-base-content/70 transition"
                  >
                    restore the original
                  </button>
                </div>
                <div class="paper-rule" aria-hidden="true"></div>
                <textarea
                  id="preamble"
                  name="preamble"
                  rows="14"
                  wrap="soft"
                  class="w-full bg-transparent border-0 outline-none focus:ring-0 px-0 py-3 text-[13px] font-mono leading-[1.7] resize-y placeholder:text-base-content/35"
                  phx-debounce="300"
                ><%= @preamble %></textarea>
                <div class="paper-rule" aria-hidden="true"></div>
                <p class="mt-3 text-xs italic opacity-60 leading-relaxed max-w-prose">
                  Sent verbatim ahead of the subject. The aim is to dial it in here and then bake the final into <code class="font-mono text-[12px]">ImageGenerator.default_preamble/0</code>.
                </p>
              </div>
            </details>
          </form>
        </section>

        <section
          aria-live="polite"
          aria-busy={to_string(@result.loading)}
          class="rise rise-4"
        >
          <p class="text-xs tracking-[0.2em] uppercase opacity-60 mb-4">The plate</p>
          <.async_result :let={image} assign={@result}>
            <:loading>
              <.engraving_panel
                elapsed={@elapsed_seconds}
                lower={@lower_bound_s}
                upper={@upper_bound_s}
                verb={current_verb(@elapsed_seconds)}
              />
            </:loading>
            <:failed :let={reason}>
              <.error_panel reason={reason} />
            </:failed>
            <%= if image do %>
              <.proof_panel image={image} />
            <% else %>
              <.blank_panel />
            <% end %>
          </.async_result>

          <div :if={@history != []} class="mt-14">
            <div class="flex items-baseline justify-between mb-5">
              <p class="text-xs tracking-[0.2em] uppercase opacity-60">Recent plates</p>
              <p class="text-xs italic opacity-50">
                {length(@history)} {if length(@history) == 1, do: "plate", else: "plates"}
              </p>
            </div>
            <ul class="grid grid-cols-3 gap-4">
              <li :for={entry <- @history |> Enum.take(9)} class="group">
                <.link navigate={entry.detail_path} class="block">
                  <figure class="m-0">
                    <div class="aspect-square overflow-hidden rounded-md border border-base-content/12 transition-colors group-hover:border-base-content/35">
                      <img
                        src={entry.proxy_path}
                        alt={entry.subject}
                        loading="lazy"
                        decoding="async"
                        class="w-full h-full object-cover"
                      />
                    </div>
                    <figcaption class="mt-2 text-[11px] italic opacity-60 line-clamp-2 leading-tight">
                      {entry.subject}
                    </figcaption>
                  </figure>
                </.link>
              </li>
            </ul>
          </div>
        </section>
      </main>
    </div>
    """
  end

  # ── Field block: hairline-ruled paper slip ──────────────────────

  attr :label, :string, required: true
  attr :hint_text, :string, default: nil
  slot :inner_block, required: true
  slot :hint
  slot :footer

  defp field_block(assigns) do
    ~H"""
    <div class="mt-10 first:mt-0">
      <div class="flex items-baseline justify-between gap-3 mb-1">
        <span class="text-xs tracking-[0.2em] uppercase opacity-70">
          {@label}
        </span>
        <span :if={@hint_text} class="text-xs italic opacity-55">
          {@hint_text}
        </span>
        <span :for={h <- @hint}>
          {render_slot(h)}
        </span>
      </div>
      <div class="paper-rule" aria-hidden="true"></div>
      <div>
        {render_slot(@inner_block)}
      </div>
      <div class="paper-rule" aria-hidden="true"></div>
      <p :for={f <- @footer} class="mt-3 text-xs italic opacity-60 leading-relaxed max-w-prose">
        {render_slot(f)}
      </p>
    </div>
    """
  end

  # ── Plate states ────────────────────────────────────────────────

  attr :image, :map, required: true

  defp proof_panel(assigns) do
    ~H"""
    <figure class="m-0">
      <div class="rounded-lg p-3 shadow-[0_20px_60px_-30px_rgba(26,22,17,0.35)]">
        <img
          src={data_url(@image)}
          alt={@image.subject}
          class="block w-full rounded"
        />
      </div>
      <figcaption class="mt-5 flex flex-wrap items-baseline justify-between gap-4">
        <dl class="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[11px] tracking-[0.15em] uppercase opacity-55">
          <div class="flex items-baseline gap-1.5">
            <dt class="opacity-70">Press</dt>
            <dd class="font-mono normal-case tracking-normal text-xs">{@image.model}</dd>
          </div>
          <div class="flex items-baseline gap-1.5">
            <dt class="opacity-70">Plate</dt>
            <dd class="font-mono normal-case tracking-normal text-xs">{@image.size}</dd>
          </div>
          <div class="flex items-baseline gap-1.5">
            <dt class="opacity-70">Grade</dt>
            <dd class="font-mono normal-case tracking-normal text-xs">{@image.quality}</dd>
          </div>
          <div class="flex items-baseline gap-1.5">
            <dt class="opacity-70">Time</dt>
            <dd class="font-mono normal-case tracking-normal text-xs">
              {format_duration(@image.took_ms)}
            </dd>
          </div>
        </dl>
        <a
          href={data_url(@image)}
          download={download_filename(@image)}
          class="inline-flex items-center gap-2 min-h-[44px] px-5 rounded-full border border-base-content/25 hover:border-base-content/70 hover:bg-base-content/5 text-sm transition-colors"
        >
          <span aria-hidden="true">↓</span>
          <span>Download PNG</span>
        </a>
      </figcaption>
      <details class="mt-6 text-sm">
        <summary class="cursor-pointer inline-flex items-center gap-2 text-xs tracking-[0.2em] uppercase opacity-60 hover:opacity-100 transition-opacity list-none [&::-webkit-details-marker]:hidden">
          <span class="transition-transform group-open:rotate-90" aria-hidden="true">›</span>
          <span>Prompt as sent</span>
        </summary>
        <pre class="mt-3 p-4 rounded-md bg-base-200/50 border border-base-content/10 whitespace-pre-wrap font-mono text-[12px] leading-relaxed text-base-content/80"><%= @image.prompt %></pre>
      </details>
    </figure>
    """
  end

  defp blank_panel(assigns) do
    ~H"""
    <div class="aspect-[3/2] flex flex-col items-center justify-center rounded-lg border border-dashed border-base-content/15 bg-base-200/15 text-center px-8">
      <span aria-hidden="true" class="ornament text-3xl mb-5 opacity-70">✥</span>
      <p class="display display-italic text-3xl md:text-4xl leading-tight opacity-80">
        The plate waits.
      </p>
      <p class="mt-3 text-sm italic opacity-55 max-w-sm leading-relaxed">
        Type a subject. Pull a proof.
      </p>
    </div>
    """
  end

  attr :elapsed, :integer, required: true
  attr :lower, :integer, required: true
  attr :upper, :integer, required: true
  attr :verb, :string, required: true

  defp engraving_panel(assigns) do
    assigns =
      assign(assigns,
        progress_pct: progress_pct(assigns.elapsed, assigns.upper),
        lower_pct: progress_pct(assigns.lower, assigns.upper),
        elapsed_label: format_mmss(assigns.elapsed)
      )

    ~H"""
    <div class="aspect-[3/2] rounded-lg border border-base-content/12 bg-base-100/70 flex flex-col items-center justify-center px-10 py-8 text-center shadow-[inset_0_0_60px_-30px_rgba(26,22,17,0.18)]">
      <span aria-hidden="true" class="ornament text-2xl breathe opacity-70">✥</span>

      <div class="mt-5 font-mono text-5xl md:text-6xl tabular-nums tracking-tight text-base-content/85">
        {@elapsed_label}<span
          aria-hidden="true"
          class="opacity-50 animate-pulse"
          style="animation-duration: 1.1s;"
        >|</span>
      </div>

      <div
        class="mt-8 relative w-full max-w-[24rem]"
        role="progressbar"
        aria-valuemin="0"
        aria-valuemax={@upper}
        aria-valuenow={@elapsed}
        aria-label="Engraving progress"
      >
        <%!-- baseline rule --%>
        <div class="paper-rule"></div>

        <%!-- expected-range notches: lower + upper --%>
        <span
          class="absolute -top-1 h-2 w-px bg-base-content/30"
          style={"left: #{@lower_pct}%;"}
          aria-hidden="true"
        >
        </span>
        <span
          class="absolute -top-1 right-0 h-2 w-px bg-base-content/30"
          aria-hidden="true"
        >
        </span>

        <%!-- traveling marker --%>
        <span
          class="absolute -top-[3px] h-[7px] w-[7px] rounded-full bg-primary shadow-[0_0_0_3px_color-mix(in_oklch,var(--accent-terracotta)_25%,transparent)] transition-[left] duration-1000 ease-linear"
          style={"left: #{@progress_pct}%; transform: translateX(-50%);"}
          aria-hidden="true"
        >
        </span>

        <%!-- range labels under the bar --%>
        <div class="relative mt-3 text-[10px] tracking-[0.2em] uppercase opacity-50 font-mono">
          <span class="absolute" style={"left: #{@lower_pct}%; transform: translateX(-50%);"}>
            {@lower}s
          </span>
          <span class="absolute right-0">{@upper}s</span>
        </div>
      </div>

      <p class="mt-12 text-sm italic text-base-content/65" aria-live="polite">
        {@verb}
      </p>
    </div>
    """
  end

  attr :reason, :any, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="rounded-lg border border-warning/40 bg-warning/5 px-6 py-5">
      <p class="text-xs tracking-[0.2em] uppercase opacity-70">The press jammed</p>
      <p class="display text-2xl leading-tight mt-1">Couldn't pull the proof.</p>
      <pre class="mt-4 p-4 rounded-md bg-base-200/50 border border-base-content/10 text-xs leading-relaxed font-mono whitespace-pre-wrap text-base-content/80"><%= format_reason(@reason) %></pre>
    </div>
    """
  end

  # ── Helpers ─────────────────────────────────────────────────────

  defp current_verb(elapsed) do
    idx = div(elapsed, 6) |> rem(length(@verbs))
    Enum.at(@verbs, idx)
  end

  defp progress_pct(value, upper) do
    cond do
      upper <= 0 -> 0.0
      value <= 0 -> 0.0
      value >= upper -> 100.0
      true -> value / upper * 100
    end
  end

  defp data_url(%{bytes: bytes, mime: mime}) do
    "data:#{mime};base64,#{Base.encode64(bytes)}"
  end

  defp download_filename(%{subject: subject, id: id}) do
    slug =
      subject
      |> String.downcase()
      |> String.replace(~r/[^a-z0-9]+/, "-")
      |> String.trim("-")
      |> String.slice(0, 40)

    slug = if slug == "", do: "sketch", else: slug

    "gbrain-#{slug}-#{id}.png"
  end

  defp format_mmss(seconds) when is_integer(seconds) and seconds >= 0 do
    "#{div(seconds, 60)}:#{seconds |> rem(60) |> Integer.to_string() |> String.pad_leading(2, "0")}"
  end

  defp format_duration(ms) when ms < 1000, do: "#{ms}ms"
  defp format_duration(ms), do: "#{:erlang.float_to_binary(ms / 1000, decimals: 1)}s"

  defp format_reason(:no_api_key), do: "No OpenAI API key configured for this environment."
  defp format_reason(:empty_prompt), do: "Subject prompt was empty."

  defp format_reason({:http_error, status, msg}),
    do: "OpenAI returned #{status}: #{msg}"

  defp format_reason({:transport_error, reason}),
    do: "Couldn't reach OpenAI: #{inspect(reason)}"

  defp format_reason({:malformed_response, body}),
    do: "OpenAI returned an unexpected shape:\n#{inspect(body, pretty: true, limit: :infinity)}"

  defp format_reason({:crashed, reason}),
    do: "Image task crashed: #{inspect(reason)}"

  defp format_reason(other), do: inspect(other)

  # Expose the bounds as assigns so the template can read them.
  defp assign_bounds(socket) do
    socket
    |> assign(:lower_bound_s, @lower_bound_s)
    |> assign(:upper_bound_s, @upper_bound_s)
  end

  # Bounds are constant per session; assign once at mount via this
  # private helper. Keeps the template self-documenting.
  @impl true
  def handle_params(_params, _uri, socket) do
    {:noreply, assign_bounds(socket)}
  end
end
