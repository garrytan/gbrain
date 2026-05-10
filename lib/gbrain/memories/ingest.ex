defmodule GBrain.Memories.Ingest do
  @moduledoc """
  Single entry point for "drop a file into a brain." Converges every
  file type — markdown, text, PDF, image — on the same `Memories.put_page`
  call so there's exactly one write path on the brain side (the same path
  agents use over MCP).

  Markdown and text flow straight through. PDFs and images go through
  `MediaExtract.extract/3` (Claude API on the mothership side) to produce
  markdown first, then put_page. The brain never sees binary bytes.

  Synchronous. The caller (LiveView upload handler) blocks until the
  page is indexed on the brain. That keeps Fly's autostop honest — once
  the upload request returns, the brain has nothing else to do and can
  sleep.

  Slug landing: every upload goes to `inbox/<filename-slug>` via
  `Memories.slug_for_upload/1`. Upstream's resolver-failure convention;
  an agent (or a maintenance skill) sorts inbox into typed directories
  later.
  """

  alias GBrain.Memories
  alias GBrain.Memories.{Memory, MediaExtract}

  @type kind :: :markdown | :text | :pdf | :image
  @type result :: %{slug: String.t(), kind: kind()}
  @type error ::
          {:unsupported_type, String.t() | nil}
          | MediaExtract.error()
          | term()

  @doc """
  Take an uploaded file, route it through the right extractor, write
  the resulting markdown to the brain. Returns the slug + kind on
  success so the caller can surface useful "imported as inbox/foo" UX.
  """
  @spec from_upload(Memory.t(), String.t(), binary(), String.t() | nil) ::
          {:ok, result()} | {:error, error()}
  def from_upload(%Memory{} = memory, filename, bytes, mime_type \\ nil)
      when is_binary(filename) and is_binary(bytes) do
    kind = decide_kind(filename, mime_type)
    slug = Memories.slug_for_upload(filename)

    with {:ok, markdown} <- to_markdown(kind, filename, bytes, mime_type),
         {:ok, _} <- Memories.put_page(memory, slug, markdown) do
      {:ok, %{slug: slug, kind: kind}}
    end
  end

  @doc """
  Decide what kind of upload we're looking at. Filename extension wins
  for the unambiguous cases (`.md`, `.txt`, `.pdf`); MIME is the tiebreaker
  for everything else (e.g. browsers often label `.jpg` as `image/jpeg`).
  Public for unit testing.
  """
  @spec decide_kind(String.t(), String.t() | nil) :: kind() | :unsupported
  def decide_kind(filename, mime_type) do
    ext = filename |> Path.extname() |> String.downcase()

    cond do
      ext in [".md", ".markdown", ".mdx"] -> :markdown
      ext == ".txt" -> :text
      ext == ".pdf" or mime_type == "application/pdf" -> :pdf
      ext in [".png", ".jpg", ".jpeg", ".gif", ".webp"] -> :image
      is_binary(mime_type) and String.starts_with?(mime_type, "image/") -> :image
      is_binary(mime_type) and String.starts_with?(mime_type, "text/") -> :text
      true -> :unsupported
    end
  end

  defp to_markdown(:markdown, _filename, bytes, _mime), do: {:ok, bytes}
  defp to_markdown(:text, _filename, bytes, _mime), do: {:ok, bytes}

  defp to_markdown(:pdf, filename, bytes, _mime),
    do: MediaExtract.extract(filename, bytes, "application/pdf")

  defp to_markdown(:image, filename, bytes, mime) do
    # Default to image/png if the browser didn't tell us; Claude will
    # reject it if the type is wrong, and the error path surfaces it.
    MediaExtract.extract(filename, bytes, mime || "image/png")
  end

  defp to_markdown(:unsupported, _filename, _bytes, mime),
    do: {:error, {:unsupported_type, mime}}
end
