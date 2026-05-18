defmodule GBrainWeb.Internal.PlatesGalleryLive do
  @moduledoc """
  Internal-only gallery at `/branding/plates` listing every press
  plate in the shared bucket, newest first.

  Reads from `GBrain.Branding.PlateStore.list_plates/1` at mount.
  Each cell renders the plate's 640×640 variant via the press-plate
  proxy, which lazily resizes on the first request.

  No DB-backed pagination — at the scale we'll be working at,
  `list_plates(limit: 200)` returns in well under a second and the
  Tailwind grid handles the rest. We'll cross the "thousands of
  plates" bridge if and when we get there.
  """

  use GBrainWeb, :live_view

  alias GBrain.Branding.{Plate, PlateStore}

  @page_size 120

  @impl true
  def mount(_params, _session, socket) do
    plates =
      case PlateStore.list_plates(limit: @page_size) do
        {:ok, plates} -> plates
        _ -> []
      end

    {:ok,
     socket
     |> assign(:page_title, "Press plates")
     |> assign(:plates, plates)
     |> assign(:load_error, plates == [] && unreachable_bucket?())}
  end

  # Only flag "the bucket couldn't be reached" when list_plates
  # genuinely errored, not just when there are zero plates. We do a
  # second cheap call to disambiguate; this only runs on a true zero
  # result so it's not on the hot path.
  defp unreachable_bucket? do
    case PlateStore.list("plates/", max_keys: 1) do
      {:ok, _} -> false
      _ -> true
    end
  end

  @impl true
  def render(assigns) do
    ~H"""
    <div class="min-h-dvh">
      <header class="max-w-6xl mx-auto px-6 sm:px-10 pt-10 flex items-baseline justify-between">
        <p class="text-xs tracking-[0.2em] uppercase opacity-60 rise rise-1">
          Brand workshop <span class="opacity-40 mx-1.5">/</span>
          <span class="opacity-90">plates</span>
        </p>
        <.link
          href={~p"/branding"}
          class="text-sm opacity-60 hover:opacity-100 transition-opacity underline underline-offset-4 decoration-base-content/25 hover:decoration-base-content/70 rise rise-1"
        >
          Back to brand
        </.link>
      </header>

      <section class="max-w-6xl mx-auto px-6 sm:px-10 pt-12 pb-10">
        <div class="rise rise-2 flex items-end justify-between gap-6 flex-wrap">
          <div>
            <h1 class="display display-xl text-5xl md:text-7xl leading-[0.95]">
              The plate book<span class="display-italic">.</span>
            </h1>
            <p class="mt-6 text-lg text-base-content/70 leading-relaxed max-w-2xl">
              Every proof the workshop has pulled, in order of last struck. {length(@plates)} {if length(
                                                                                                    @plates
                                                                                                  ) ==
                                                                                                    1,
                                                                                                  do:
                                                                                                    "plate",
                                                                                                  else:
                                                                                                    "plates"}.
            </p>
          </div>
          <.link
            navigate={~p"/branding/plates/new"}
            class="inline-flex items-center justify-center gap-2.5 min-h-[44px] px-6 rounded-full border border-base-content/25 hover:border-base-content/70 hover:bg-base-content/5 text-sm tracking-[0.16em] uppercase transition-colors"
          >
            <span aria-hidden="true">◆</span>
            <span>Pull a new proof</span>
          </.link>
        </div>
        <div class="mt-10 paper-rule rise rise-3" aria-hidden="true"></div>
      </section>

      <main id="main-content" class="max-w-6xl mx-auto px-6 sm:px-10 pb-24">
        <%= cond do %>
          <% @load_error -> %>
            <.error_state />
          <% @plates == [] -> %>
            <.empty_state />
          <% true -> %>
            <ul class="grid gap-x-6 gap-y-10 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 rise rise-4">
              <li :for={plate <- @plates} class="group">
                <.link
                  navigate={detail_path(plate)}
                  class="block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-base-content/40 focus-visible:ring-offset-2 focus-visible:ring-offset-base-100 rounded-md"
                >
                  <figure class="m-0">
                    <div class="aspect-square overflow-hidden rounded-md border border-base-content/12 bg-base-200/30 transition-colors group-hover:border-base-content/35">
                      <img
                        src={Plate.proxy_path(plate, "640x640.png")}
                        alt={plate.subject || plate.slug}
                        loading="lazy"
                        decoding="async"
                        class="w-full h-full object-cover"
                      />
                    </div>
                    <figcaption class="mt-3">
                      <p class="text-sm leading-snug line-clamp-2 text-base-content/85">
                        {plate.subject || plate.slug}
                      </p>
                      <p class="mt-1 text-[11px] font-mono tracking-tight opacity-50">
                        {pretty_ts(plate.ts)}
                      </p>
                    </figcaption>
                  </figure>
                </.link>
              </li>
            </ul>
        <% end %>
      </main>
    </div>
    """
  end

  defp empty_state(assigns) do
    ~H"""
    <div class="aspect-[3/1] flex flex-col items-center justify-center rounded-lg border border-dashed border-base-content/15 bg-base-200/15 text-center px-8">
      <span aria-hidden="true" class="ornament text-3xl mb-5 opacity-70">✥</span>
      <p class="display display-italic text-3xl md:text-4xl leading-tight opacity-80">
        Nothing struck yet.
      </p>
      <p class="mt-3 text-sm italic opacity-55 max-w-sm leading-relaxed">
        Pull a proof in the workshop and it'll land here.
      </p>
      <.link
        navigate={~p"/branding/plates/new"}
        class="mt-6 inline-flex items-center justify-center gap-2.5 min-h-[44px] px-6 rounded-full bg-primary text-primary-content text-sm tracking-[0.16em] uppercase hover:bg-primary/90 transition-colors"
      >
        Open the workshop
      </.link>
    </div>
    """
  end

  defp error_state(assigns) do
    ~H"""
    <div class="rounded-lg border border-warning/40 bg-warning/5 px-6 py-5">
      <p class="text-xs tracking-[0.2em] uppercase opacity-70">The bucket didn't answer</p>
      <p class="display text-2xl leading-tight mt-1">Couldn't reach press plates.</p>
      <p class="mt-3 text-sm italic opacity-70 leading-relaxed max-w-prose">
        The press-plates Tigris bucket is unreachable from this environment. Check the operator log, retry, or open the workshop and pull a fresh proof to test the upload path.
      </p>
    </div>
    """
  end

  defp detail_path(%Plate{ts: ts, slug: slug}), do: "/branding/plates/#{ts}/#{slug}"

  # Turn the bucket's ISO-basic timestamp back into something a
  # human reads at a glance. "20260518T084156.607Z" → "2026-05-18 08:41 UTC".
  defp pretty_ts(
         <<y::binary-size(4), m::binary-size(2), d::binary-size(2), "T", hh::binary-size(2),
           mm::binary-size(2), _rest::binary>>
       ) do
    "#{y}-#{m}-#{d} #{hh}:#{mm} UTC"
  end

  defp pretty_ts(other), do: other
end
