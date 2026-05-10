defmodule GBrain.Memories.MediaExtract do
  @moduledoc """
  Convert a binary file (PDF, image) into structured markdown by handing
  the bytes to Claude with an extraction prompt. Synchronous — returns
  markdown when the model finishes, or `{:error, reason}`.

  Called from the upload flow on the mothership side so the brain runtime
  never sees binary bytes. The brain only ever receives the resulting
  markdown via `put_page`. Keeps the brain ignorant of LLM credentials,
  per-format extraction logic, and binary file types.

  Defensive about file types we don't support — anything that isn't a
  PDF or `image/*` returns `{:error, {:unsupported_mime, _}}` so the
  caller can decide whether to skip, surface an error, or fall back.
  """

  require Logger

  @model "claude-sonnet-4-6"
  @max_tokens 8192
  @anthropic_endpoint "https://api.anthropic.com/v1/messages"
  @receive_timeout_ms 120_000

  @type kind :: :pdf | :image
  @type error ::
          :no_anthropic_api_key
          | {:unsupported_mime, String.t() | nil}
          | {:claude_api_error, integer(), term()}
          | {:claude_request_failed, term()}
          | {:empty_response, term()}

  @spec extract(String.t(), binary(), String.t()) :: {:ok, String.t()} | {:error, error()}
  def extract(filename, bytes, mime_type) when is_binary(bytes) and is_binary(mime_type) do
    case content_block(bytes, mime_type) do
      {:ok, block} -> call_claude(filename, block)
      {:error, _} = err -> err
    end
  end

  defp content_block(bytes, "application/pdf") do
    {:ok,
     %{
       "type" => "document",
       "source" => %{
         "type" => "base64",
         "media_type" => "application/pdf",
         "data" => Base.encode64(bytes)
       }
     }}
  end

  defp content_block(bytes, "image/" <> _ = mime) do
    {:ok,
     %{
       "type" => "image",
       "source" => %{
         "type" => "base64",
         "media_type" => mime,
         "data" => Base.encode64(bytes)
       }
     }}
  end

  defp content_block(_bytes, mime), do: {:error, {:unsupported_mime, mime}}

  defp call_claude(filename, content_block) do
    case System.get_env("ANTHROPIC_API_KEY") do
      nil ->
        {:error, :no_anthropic_api_key}

      "" ->
        {:error, :no_anthropic_api_key}

      key ->
        body = %{
          "model" => @model,
          "max_tokens" => @max_tokens,
          "messages" => [
            %{
              "role" => "user",
              "content" => [
                content_block,
                %{"type" => "text", "text" => extraction_prompt(filename)}
              ]
            }
          ]
        }

        case Req.post(
               url: @anthropic_endpoint,
               json: body,
               headers: [
                 {"x-api-key", key},
                 {"anthropic-version", "2023-06-01"}
               ],
               receive_timeout: @receive_timeout_ms,
               retry: false
             ) do
          {:ok, %Req.Response{status: 200, body: %{"content" => [%{"text" => md} | _]}}}
          when is_binary(md) ->
            {:ok, md}

          {:ok, %Req.Response{status: 200, body: body}} ->
            Logger.warning(
              "[media_extract] 200 but couldn't parse text content. body=#{inspect(body, limit: 200)}"
            )

            {:error, {:empty_response, body}}

          {:ok, %Req.Response{status: status, body: body}} ->
            {:error, {:claude_api_error, status, body}}

          {:error, reason} ->
            {:error, {:claude_request_failed, reason}}
        end
    end
  end

  @doc """
  The prompt sent alongside the document/image. Single source of truth
  for the extraction shape. Public for unit tests and prompt iteration.
  """
  @spec extraction_prompt(String.t()) :: String.t()
  def extraction_prompt(filename) do
    """
    You're extracting the content of `#{filename}` into structured markdown
    for a personal knowledge brain.

    Output requirements:
    - Start with the file's apparent title (or the filename if there isn't
      one) as an H1 heading.
    - Use H2/H3 to follow the document's own structure. Don't invent
      section breaks the document doesn't have.
    - Preserve direct quotes verbatim. Don't summarize quoted passages.
    - Keep dates, names, and figures exactly as written.
    - For images: describe the relevant content factually. Don't speculate
      about what's depicted beyond what's visible.
    - End with a "## Key entities mentioned" section — people and
      organizations named in the document, one per line as `- Name`.

    Output markdown only. No preamble, no commentary, no surrounding
    code fences.
    """
  end
end
