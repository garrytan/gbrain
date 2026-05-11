defmodule GBrainWeb.Marketing.DocsHTML do
  use GBrainWeb, :html

  alias Sitepress.Page

  embed_templates "docs_html/*"

  @doc """
  Build the public URL for a docs page in a section. `/` (the
  section's index) maps to `/docs/<section>`; everything else is
  `/docs/<section><url_path>`.
  """
  def page_url(section, %Page{url_path: "/"}), do: ~p"/docs/#{section}"

  def page_url(section, %Page{url_path: url_path}) do
    segments = url_path |> String.trim_leading("/") |> String.split("/")
    ~p"/docs/#{section}/#{segments}"
  end

  @doc "URL for the raw-markdown variant of a page (appends `.md`)."
  def raw_md_url(section, %Page{url_path: "/"}), do: ~p"/docs/#{section}/index.md"

  def raw_md_url(section, %Page{url_path: url_path}) do
    segments = url_path |> String.trim_leading("/") |> String.split("/")
    {leading, [last]} = Enum.split(segments, -1)
    ~p"/docs/#{section}/#{leading ++ [last <> ".md"]}"
  end
end
