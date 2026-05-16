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
  A clean ink line drawing in the spirit of a vintage scientific illustration, rendered with the precision of an SVG: deliberate even-weight strokes, crisp outlines, no painted shading, no cross-hatching, no halftones, no fills, no gradients. The image is line work only. Closed shapes are left empty rather than filled. Spot blacks may appear only where the subject genuinely calls for them, never as field shading or background tone.

  Drawn directly onto a fully transparent background. No paper, no mat, no border, no rectangle, no vignette, no surrounding fill. Every pixel outside the actual line strokes must be transparent so the host page's background shows through.

  The scene is a single carefully composed tableau, symmetrically arranged in the Wes Anderson manner: deliberate framing, centered subject, balanced negative space, every prop placed on purpose. The characters carry depth. They look like they have lived a whole eccentric life before this frame. Refined, dignified, intelligent. Never cute, never cartoonish, never scary, never grotesque.

  Costume defaults to late-Victorian and Edwardian refinement wherever it fits the subject: white tie and tails, an ascot or cravat, a tophat, a waxed mustache, a monocle, a pocket watch on a chain. If the subject is on a bicycle it is a penny-farthing. If it is at a desk, the desk is a leather-topped partners' desk with brass. If it is at sea, the vessel is a rigged schooner or a brass-fitted submersible. Choose the period-correct apparatus, never the modern one.

  The mood is bright, optimistic, and joyful. The world is curious and capable; the future arrives as something delightful. Subjects are alive with quiet enthusiasm: pursuing a new idea, demonstrating an invention, embarking on a discovery, sharing a small triumph. Mythological creatures or oversized animals are welcome but rendered as charming, dignified collaborators, never as monsters.

  Avoid: skulls, bones, skeletons, death imagery, gothic motifs, occult symbols, horror, dread, melancholy, gloom, sinister or ominous compositions, weaponry, blood, darkness, any background fill, paper texture, sepia wash, vignette, framing rectangle, cross-hatching, dense shading, watercolor wash, pastel fills, photorealism, full color rendering, computer 3D look, text within the image, garish or threatening expressions, contemporary clothing, contemporary technology. 16:9 composition.
  """

  @api_url "https://api.openai.com/v1/images/generations"
  @default_model "gpt-image-1"
  @default_size "1536x1024"
  @default_quality "high"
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
  Generate an image from a subject prompt.

  ## Options

    * `:preamble` — style description prepended to the prompt.
      Defaults to `default_preamble/0`.
    * `:model` — OpenAI model. Defaults to `"gpt-image-1"`.
    * `:size` — `"1536x1024"` (16:9) by default. Other valid values
      per OpenAI: `"1024x1024"`, `"1024x1536"`.
    * `:quality` — `"low" | "medium" | "high" | "auto"`. Default
      `"high"` — the engraving aesthetic falls apart below that.
    * `:req_options` — extra options merged into the Req request.
      Tests pass `[plug: fake]` here to intercept without HTTP.

  Returns `{:ok, %{bytes, mime, prompt, model, size, quality, took_ms}}`
  or `{:error, reason}`.
  """
  @spec generate(String.t(), keyword()) ::
          {:ok, map()} | {:error, term()}
  def generate(subject, opts \\ []) when is_binary(subject) do
    preamble = Keyword.get(opts, :preamble, @default_preamble)
    model = Keyword.get(opts, :model, @default_model)
    size = Keyword.get(opts, :size, @default_size)
    quality = Keyword.get(opts, :quality, @default_quality)

    subject = String.trim(subject)

    cond do
      subject == "" ->
        {:error, :empty_prompt}

      true ->
        with {:ok, key} <- fetch_api_key(),
             prompt = compose_prompt(preamble, subject),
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
             took_ms: took
           }}
        end
    end
  end

  defp compose_prompt(preamble, subject) do
    """
    #{String.trim(preamble)}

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
