defmodule GBrainWeb.Dev.BrandingGraphicsLive do
  @moduledoc """
  Dev-only workshop at `/branding/graphics` for iterating on the
  brand sketch style.

  Two text inputs (style preamble + subject prompt), one Generate
  button, an async-rendered image, and a download link. No DB, no
  persistence — page refresh loses the image, by design. Once the
  preamble lands somewhere we like, we'll bake it into
  `GBrain.Branding.ImageGenerator.default_preamble/0`.

  ## Gating

  Mounted only when `:dev_routes` is true (router-level gate). The
  `mount/3` also calls `GBrainWeb.DevOnly.ensure!/0` as a runtime
  tripwire — same pattern as `DevCmdKLive`, `Dev.ArticlesController`.

  ## Async

  `Req.request/1` to OpenAI runs 20–90s at quality=high. We use
  `start_async/3` so the LiveView stays interactive (you can still
  edit the preamble while a render is in flight). `handle_async/3`
  drops the bytes into an `AsyncResult` the template renders via
  `<.async_result>`.
  """

  use GBrainWeb, :live_view

  alias GBrain.Branding.ImageGenerator
  alias Phoenix.LiveView.AsyncResult

  @impl true
  def mount(_params, _session, socket) do
    GBrainWeb.DevOnly.ensure!()

    {:ok,
     socket
     |> assign(:page_title, "Branding workshop")
     |> assign(:preamble, ImageGenerator.default_preamble())
     |> assign(:subject, "")
     |> assign(:result, AsyncResult.ok(nil))
     |> assign(:history, [])}
  end

  @impl true
  def handle_event("form-change", %{"preamble" => preamble, "subject" => subject}, socket) do
    {:noreply,
     socket
     |> assign(:preamble, preamble)
     |> assign(:subject, subject)}
  end

  @impl true
  def handle_event("generate", _params, socket) do
    subject = String.trim(socket.assigns.subject)
    preamble = socket.assigns.preamble

    cond do
      subject == "" ->
        {:noreply, socket |> put_flash(:error, "Type a subject prompt first.")}

      true ->
        {:noreply,
         socket
         |> clear_flash()
         |> assign(:result, AsyncResult.loading())
         |> start_async(:generate, fn ->
           ImageGenerator.generate(subject, preamble: preamble)
         end)}
    end
  end

  @impl true
  def handle_event("reset-preamble", _params, socket) do
    {:noreply, assign(socket, :preamble, ImageGenerator.default_preamble())}
  end

  @impl true
  def handle_async(:generate, {:ok, {:ok, %{} = image}}, socket) do
    image = Map.put(image, :id, System.unique_integer([:positive, :monotonic]))

    {:noreply,
     socket
     |> assign(:result, AsyncResult.ok(image))
     |> update(:history, &[image | &1])}
  end

  def handle_async(:generate, {:ok, {:error, reason}}, socket) do
    {:noreply, assign(socket, :result, AsyncResult.failed(socket.assigns.result, reason))}
  end

  def handle_async(:generate, {:exit, reason}, socket) do
    {:noreply,
     assign(socket, :result, AsyncResult.failed(socket.assigns.result, {:crashed, reason}))}
  end

  # ── Render ──────────────────────────────────────────────────────

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh bg-base-100 text-base-content">
      <header class="max-w-5xl mx-auto px-6 pt-10 pb-6 flex items-baseline justify-between">
        <div>
          <p class="text-xs tracking-[0.2em] uppercase opacity-60">Dev workshop</p>
          <h1 class="display text-3xl tracking-tight mt-1">Branding graphics</h1>
          <p class="text-sm opacity-60 mt-1">
            Iterate on the brand sketch style. No persistence — refresh loses everything.
          </p>
        </div>
        <.link
          navigate={~p"/branding"}
          class="text-sm opacity-60 hover:opacity-100 transition-opacity"
        >
          ← Brand
        </.link>
      </header>

      <main class="max-w-5xl mx-auto px-6 pb-24 grid lg:grid-cols-[1fr_1.2fr] gap-10">
        <section>
          <form
            phx-change="form-change"
            phx-submit="generate"
            class="flex flex-col gap-6"
          >
            <div>
              <div class="flex items-center justify-between mb-2">
                <label
                  for="subject"
                  class="text-sm font-medium"
                >
                  Subject prompt
                </label>
                <span class="text-xs opacity-50">what to draw</span>
              </div>
              <textarea
                id="subject"
                name="subject"
                rows="3"
                placeholder="A kraken consulting a library. An owl operating a brass telescope. A pelican delivering a stack of dispatches."
                class="w-full px-3 py-2 rounded-md border border-base-content/15 bg-base-200/30 focus:bg-base-100 focus:border-base-content/40 focus:outline-none text-base leading-relaxed resize-y"
                phx-debounce="200"
              ><%= @subject %></textarea>
            </div>

            <div>
              <div class="flex items-center justify-between mb-2">
                <label for="preamble" class="text-sm font-medium">
                  Style preamble
                </label>
                <button
                  type="button"
                  phx-click="reset-preamble"
                  class="text-xs opacity-60 hover:opacity-100 transition-opacity"
                >
                  Reset to default
                </button>
              </div>
              <textarea
                id="preamble"
                name="preamble"
                rows="14"
                class="w-full px-3 py-2 rounded-md border border-base-content/15 bg-base-200/30 focus:bg-base-100 focus:border-base-content/40 focus:outline-none text-sm font-mono leading-relaxed resize-y"
                phx-debounce="300"
              ><%= @preamble %></textarea>
              <p class="mt-2 text-xs opacity-60">
                The engraving style description sent ahead of the subject. Tune until the output reads as gbrain, then we bake it into <code class="text-xs">ImageGenerator.default_preamble/0</code>.
              </p>
            </div>

            <div class="flex items-center gap-4">
              <button
                type="submit"
                disabled={@result.loading}
                class="btn btn-primary rounded-full px-7 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {if @result.loading, do: "Generating…", else: "Generate"}
              </button>
              <span :if={@result.loading} class="text-sm opacity-60">
                gpt-image-1 at high quality takes 20–90s.
              </span>
            </div>
          </form>
        </section>

        <section aria-live="polite" aria-busy={to_string(@result.loading)}>
          <.async_result :let={image} assign={@result}>
            <:loading>
              <.spinner_panel />
            </:loading>
            <:failed :let={reason}>
              <.error_panel reason={reason} />
            </:failed>
            <%= if image do %>
              <.result_panel image={image} />
            <% else %>
              <.empty_panel />
            <% end %>
          </.async_result>

          <div :if={@history != []} class="mt-10">
            <h2 class="text-xs tracking-[0.2em] uppercase opacity-60 mb-3">
              This session
            </h2>
            <ul class="grid grid-cols-3 gap-3">
              <li
                :for={img <- @history |> Enum.take(6)}
                class="aspect-[3/2] overflow-hidden rounded-md border border-base-content/10 bg-base-200/30"
              >
                <img
                  src={data_url(img)}
                  alt={img.subject}
                  title={img.subject}
                  class="w-full h-full object-cover"
                />
              </li>
            </ul>
          </div>
        </section>
      </main>
    </div>
    """
  end

  attr :image, :map, required: true

  defp result_panel(assigns) do
    ~H"""
    <figure class="flex flex-col gap-4">
      <img
        src={data_url(@image)}
        alt={@image.subject}
        class="w-full rounded-lg border border-base-content/10 bg-base-200/30 shadow-sm"
      />
      <figcaption class="flex items-center justify-between gap-4">
        <div class="text-xs opacity-60 leading-relaxed flex-1 min-w-0">
          <span class="font-mono">{@image.model}</span>
          · <span class="font-mono">{@image.size}</span>
          · <span class="font-mono">{@image.quality}</span>
          · <span>{format_duration(@image.took_ms)}</span>
        </div>
        <a
          href={data_url(@image)}
          download={download_filename(@image)}
          class="btn btn-sm rounded-full border border-base-content/20 hover:border-base-content/60 transition-colors"
        >
          Download PNG
        </a>
      </figcaption>
      <details class="text-xs opacity-70">
        <summary class="cursor-pointer hover:opacity-100">Show prompt sent</summary>
        <pre class="mt-2 p-3 rounded bg-base-200/40 whitespace-pre-wrap font-mono leading-relaxed"><%= @image.prompt %></pre>
      </details>
    </figure>
    """
  end

  defp empty_panel(assigns) do
    ~H"""
    <div class="aspect-[3/2] flex items-center justify-center rounded-lg border border-dashed border-base-content/15 bg-base-200/20">
      <p class="text-sm opacity-50">Type a subject. Hit Generate.</p>
    </div>
    """
  end

  defp spinner_panel(assigns) do
    ~H"""
    <div class="aspect-[3/2] flex flex-col items-center justify-center rounded-lg border border-base-content/10 bg-base-200/30 gap-4">
      <div class="loading loading-spinner loading-md opacity-60"></div>
      <p class="text-sm opacity-60">Engraving…</p>
    </div>
    """
  end

  attr :reason, :any, required: true

  defp error_panel(assigns) do
    ~H"""
    <div class="p-5 rounded-lg border border-warning/30 bg-warning/5">
      <p class="font-medium text-sm">Couldn't generate the image.</p>
      <pre class="mt-2 text-xs opacity-70 whitespace-pre-wrap font-mono"><%= format_reason(@reason) %></pre>
    </div>
    """
  end

  # ── Helpers ─────────────────────────────────────────────────────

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
end
