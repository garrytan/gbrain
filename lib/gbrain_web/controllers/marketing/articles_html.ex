defmodule GBrainWeb.Marketing.ArticlesHTML do
  use GBrainWeb, :html

  alias Sitepress.Page

  embed_templates "articles_html/*"

  @doc "Public URL for an article."
  def article_url(%Page{slug: slug}), do: ~p"/articles/#{slug}"

  @doc "Raw-markdown URL for an article (appends `.md`)."
  def raw_md_url(%Page{slug: slug}), do: ~p"/articles/#{slug <> ".md"}"

  @doc """
  Render a publish date for human readers. Accepts ISO-8601 date or
  datetime; falls back to the raw string if it can't parse, so
  authors never get a silent blank.
  """
  def format_date(nil), do: ""
  def format_date(""), do: ""

  def format_date(value) when is_binary(value) do
    cond do
      match?({:ok, _, _}, DateTime.from_iso8601(value)) ->
        {:ok, dt, _} = DateTime.from_iso8601(value)
        Calendar.strftime(dt, "%B %-d, %Y")

      match?({:ok, _}, Date.from_iso8601(value)) ->
        {:ok, d} = Date.from_iso8601(value)
        Calendar.strftime(d, "%B %-d, %Y")

      true ->
        value
    end
  end
end
