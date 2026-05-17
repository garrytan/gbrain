defmodule GBrain.Branding.ImageGenerator do
  @moduledoc """
  Generate branded sketches via OpenAI's `gpt-image-1` model.

  The output target is the gbrain brand voice: 19th-century steel
  engraving / natural-history-plate style, warm dark ink on aged
  sepia paper, dense cross-hatching, single dramatic subject.

  Two inputs combine into the API prompt:

    * **Style preamble** — the engraving-style description above.
      Held as a module default; the dev workshop edits it inline so
      we can tune it before baking the final into a file.
    * **Subject prompt** — what to draw ("a kraken consulting a
      library", "an owl operating a telescope").

  The combined prompt goes to OpenAI; the returned PNG bytes come
  back in-memory. No persistence yet — the dev workshop renders
  them inline and lets you download.

  ## Boundary

  Lives in the top-level `GBrain` context so it can read the
  `openai_api_key` out of `Application.get_env(:gbrain, :inference)`
  the same way `inference_proxy.ex:421` does. The web layer reaches
  it through `GBrain.Branding.ImageGenerator.generate/2`; nothing
  else routes here.

  ## HTTP client injection

  `Req` is the default. Tests pass `:req_options` with `plug:` to
  intercept the request — see
  `test/gbrain/branding/image_generator_test.exs`.
  """

  # One paragraph per line. Newlines in the heredoc are real newlines
  # in the string, so each paragraph stays a single line that the
  # textarea soft-wraps to its own width. Don't break paragraphs across
  # source lines — that bakes hard wraps into the prompt.
  @default_preamble """
  A hand-drawn ink illustration in the spirit of a 19th-century etched plate or naturalist's pen-and-ink sketch. Varied line weights with the nervous, hand-drawn quality of a quick-pen drawing: confident heavier outlines, lighter interior lines, occasional doubled or broken strokes, and small imperfections that read as drawn-by-hand rather than traced or vectorized. The marks should feel etched into a plate, not smoothed by software.

  Selective cross-hatching, parallel hatching, and stippling are welcome to suggest shadow, volume, fabric folds, texture, and atmosphere. Apply this hatching to the subject itself, to give the drawing real depth and texture, but never as a background field, never as a rectangular block of tone, and never across the whole frame. No solid fills. Closed shapes stay open rather than filled black, except for the occasional spot of solid ink where the subject genuinely calls for it (a pupil, a button hole, a small shadowed cavity).

  Critical output requirement: the PNG must have a real alpha channel and every pixel that is not part of the rendered figure or its immediate props must be fully transparent (alpha = 0). Do not paint a cream-colored, near-white, paper-textured, or off-white background. Do not draw a square or rectangular canvas behind the subject. Do not add a vignette or soft wash around the figure. The canvas behind and surrounding the ink is empty, not painted in any color. The host page will provide its own paper; the illustration must not bring its own.

  Hatching and cross-hatching belong on the subject only (cloth folds, hair, the side of an inkwell), never as a backdrop fill. The air around the figure stays transparent.

  The scene is a single carefully composed tableau, symmetrically arranged in the Wes Anderson manner: deliberate framing, centered subject, balanced negative space, every prop placed on purpose. The characters carry depth. They look like they have lived a whole eccentric life before this frame. Refined, dignified, intelligent. Never cute, never cartoonish, never scary, never grotesque.

  Gaze and attention are critical. Each figure's eyes, head, and posture are clearly directed at the object, person, or task they are engaged with. If the subject is writing, the eyes follow the pen. If the subject is reading, the eyes follow the page. If the subject is examining something through a magnifying glass, the eyes follow the lens. If the subject is reaching for a book, the eyes track the book. Never a vacant middle-distance stare, never daydreaming, never looking off into nowhere. The eye line communicates focus on the work.

  Cast subjects from across the period. When the subject is a single person, default to a woman as often as a man. When the subject is a team, mix women and men together. Draw inspiration from figures like Ada Lovelace, Marie Curie, Beatrix Potter, Ida B. Wells, alongside their male counterparts. Every figure, regardless of gender, is rendered as intelligent, capable, and dignified. Avoid making women either decorative or peripheral.

  Costume is late-Victorian or Edwardian and follows the figure. Women wear pinned-up hair, high lace or velvet collars, fitted waistcoats over blouses with mutton sleeves, watch chains, full skirts, occasionally a small hat. Men wear waistcoats and ascots or cravats, the occasional tophat, sometimes a waxed mustache, rolled cuffs at a desk. The apparatus around the subject is period-correct: a leather-topped partners' desk with brass, a penny-farthing, a rigged schooner, a brass-fitted submersible, a calculating engine, an orrery. Never modern technology, never contemporary clothing.

  The mood is bright, optimistic, and joyful. The world is curious and capable; the future arrives as something delightful. Subjects are alive with quiet enthusiasm: pursuing a new idea, demonstrating an invention, embarking on a discovery, sharing a small triumph. Mythological creatures or oversized animals are welcome but rendered as charming, dignified collaborators, never as monsters.

  Avoid: skulls, bones, skeletons, death imagery, gothic motifs, occult symbols, horror, dread, melancholy, gloom, sinister or ominous compositions, weaponry, blood, darkness, any background fill, paper texture, sepia wash, vignette, framing rectangle, painted shading, watercolor wash, pastel fills, photorealism, full color rendering, computer 3D look, vector-clean perfect strokes, text within the image, garish or threatening expressions, contemporary clothing, contemporary technology. 16:9 composition.
  """

  @api_url "https://api.openai.com/v1/images/generations"
  @default_model "gpt-image-1"
  @default_size "1536x1024"
  @default_quality "high"
  @default_ink :dark

  # gpt-image-1's supported sizes. Anything outside this list is
  # rejected by the API.
  @sizes [
    %{key: "1024x1024", label: "Square", ratio: "1:1"},
    %{key: "1536x1024", label: "Landscape", ratio: "3:2"},
    %{key: "1024x1536", label: "Portrait", ratio: "2:3"}
  ]

  # Stamp appended to the preamble when :ink is :light, so the
  # strokes render in a pale color for placement on dark slides.
  @light_ink_stamp "Render every line stroke in a pale off-cream color near #F4EFE3, with no dark ink anywhere. The strokes must read clearly on a dark slide background. Every other rule above still applies; only the ink color changes from dark to pale."
  # OpenAI requests can stretch past 60s at quality=high; give it
  # 120s of headroom so we surface the result instead of a Req
  # timeout. The LiveView shows a spinner the whole time.
  @default_timeout_ms 120_000

  @doc """
  Default style preamble. The LiveView seeds its textarea with this.
  """
  @spec default_preamble() :: String.t()
  def default_preamble, do: @default_preamble

  @doc """
  Size presets the workshop's chips render from. Each entry has a
  `:key` (the API value) and a human label + aspect ratio.
  """
  @spec sizes() :: [map()]
  def sizes, do: @sizes

  @doc """
  Generate an image from a subject prompt.

  ## Options

    * `:preamble` — style description prepended to the prompt.
      Defaults to `default_preamble/0`.
    * `:model` — OpenAI model. Defaults to `"gpt-image-1"`.
    * `:size` — `"1536x1024"` (16:9) by default. Other valid values
      per OpenAI: `"1024x1024"`, `"1024x1536"`.
    * `:quality` — `"low" | "medium" | "high" | "auto"`. Default
      `"high"` — the line-art aesthetic falls apart below that.
    * `:ink` — `:dark` (default) renders strokes in warm dark ink
      for cream/light pages; `:light` renders strokes in a pale
      off-cream color for placement on dark slide backgrounds.
    * `:req_options` — extra options merged into the Req request.
      Tests pass `[plug: fake]` here to intercept without HTTP.

  Returns `{:ok, %{bytes, mime, prompt, subject, preamble, model,
  size, quality, ink, took_ms}}` or `{:error, reason}`.
  """
  @spec generate(String.t(), keyword()) ::
          {:ok, map()} | {:error, term()}
  def generate(subject, opts \\ []) when is_binary(subject) do
    preamble = Keyword.get(opts, :preamble, @default_preamble)
    model = Keyword.get(opts, :model, @default_model)
    size = Keyword.get(opts, :size, @default_size)
    quality = Keyword.get(opts, :quality, @default_quality)
    ink = Keyword.get(opts, :ink, @default_ink)

    subject = String.trim(subject)

    cond do
      subject == "" ->
        {:error, :empty_prompt}

      true ->
        with {:ok, key} <- fetch_api_key(),
             prompt = compose_prompt(preamble, subject, ink),
             {:ok, started_at} <- {:ok, System.monotonic_time(:millisecond)},
             {:ok, b64} <- call_api(key, prompt, model, size, quality, opts) do
          bytes = Base.decode64!(b64)
          took = System.monotonic_time(:millisecond) - started_at

          {:ok,
           %{
             bytes: bytes,
             mime: "image/png",
             prompt: prompt,
             subject: subject,
             preamble: preamble,
             model: model,
             size: size,
             quality: quality,
             ink: ink,
             took_ms: took
           }}
        end
    end
  end

  defp compose_prompt(preamble, subject, ink) do
    base = String.trim(preamble)

    style =
      case ink do
        :light -> base <> "\n\n" <> @light_ink_stamp
        _ -> base
      end

    """
    #{style}

    Subject: #{subject}
    """
    |> String.trim()
  end

  defp call_api(key, prompt, model, size, quality, opts) do
    body = %{
      model: model,
      prompt: prompt,
      size: size,
      quality: quality,
      # PNG with transparent backdrop. Forces the model to render
      # ink-only; the host page's own background shows through where
      # the engraving has no marks.
      background: "transparent",
      output_format: "png",
      n: 1
    }

    req_options =
      [
        url: @api_url,
        method: :post,
        json: body,
        headers: [{"authorization", "Bearer " <> key}],
        receive_timeout: @default_timeout_ms,
        retry: false
      ]
      |> Keyword.merge(Keyword.get(opts, :req_options, []))

    case Req.request(req_options) do
      {:ok, %Req.Response{status: 200, body: %{"data" => [%{"b64_json" => b64} | _]}}}
      when is_binary(b64) and b64 != "" ->
        {:ok, b64}

      {:ok, %Req.Response{status: 200, body: body}} ->
        {:error, {:malformed_response, body}}

      {:ok, %Req.Response{status: status, body: body}} ->
        {:error, {:http_error, status, openai_message(body)}}

      {:error, reason} ->
        {:error, {:transport_error, reason}}
    end
  end

  defp fetch_api_key do
    case Application.get_env(:gbrain, :inference)[:openai_api_key] do
      key when is_binary(key) and key != "" -> {:ok, key}
      _ -> {:error, :no_api_key}
    end
  end

  defp openai_message(%{"error" => %{"message" => msg}}) when is_binary(msg), do: msg
  defp openai_message(%{"error" => err}), do: inspect(err)
  defp openai_message(other), do: inspect(other)
end
