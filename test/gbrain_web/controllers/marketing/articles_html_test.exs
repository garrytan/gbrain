defmodule GBrainWeb.Marketing.ArticlesHTMLTest do
  @moduledoc """
  Pure helpers in the articles view — URL builders + a forgiving
  date formatter.
  """

  use GBrainWeb.ConnCase, async: true

  alias GBrainWeb.Marketing.ArticlesHTML
  alias Sitepress.Page

  describe "article_url/1" do
    test "builds the public URL from the page slug" do
      assert ArticlesHTML.article_url(%Page{slug: "civic-research-101"}) ==
               "/articles/civic-research-101"
    end
  end

  describe "raw_md_url/1" do
    test "appends .md to the slug" do
      assert ArticlesHTML.raw_md_url(%Page{slug: "civic-research-101"}) ==
               "/articles/civic-research-101.md"
    end
  end

  describe "format_date/1" do
    test "ISO-8601 datetime → 'Month Day, Year'" do
      assert ArticlesHTML.format_date("2026-05-12T00:00:00Z") == "May 12, 2026"
    end

    test "ISO-8601 date → 'Month Day, Year'" do
      assert ArticlesHTML.format_date("2026-05-12") == "May 12, 2026"
    end

    test "nil / empty → empty string (no silent blank in the template)" do
      assert ArticlesHTML.format_date(nil) == ""
      assert ArticlesHTML.format_date("") == ""
    end

    test "unparseable string passes through verbatim (author preview)" do
      assert ArticlesHTML.format_date("yesterday") == "yesterday"
    end
  end
end
