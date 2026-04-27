defmodule GBrain.Content.LoaderTest do
  use ExUnit.Case, async: true

  alias GBrain.Content.Loader

  @tmp_root Path.join(System.tmp_dir!(), "gbrain-content-loader-test")

  setup do
    File.rm_rf!(@tmp_root)
    File.mkdir_p!(@tmp_root)
    on_exit(fn -> File.rm_rf!(@tmp_root) end)
    :ok
  end

  defp write_page(slug, contents) do
    path = Path.join(@tmp_root, "#{slug}.md")
    File.write!(path, contents)
    path
  end

  describe "parse!/1" do
    test "parses a page with frontmatter and body" do
      path =
        write_page("privacy", """
        ---
        title: How we handle your data
        subtitle: The plain-English version first.
        updated_at: 2026-04-16
        ---

        # The short version

        Long form body goes here.
        """)

      page = Loader.parse!(path)

      assert page.id == "privacy"
      assert page.title == "How we handle your data"
      assert page.subtitle == "The plain-English version first."
      assert page.updated_at == "2026-04-16"
      assert page.body_md =~ "short version"
      assert page.body_html =~ "<h1>"
      assert page.source_path == path
    end

    test "derives id from the basename" do
      path = write_page("terms", "---\ntitle: Terms\n---\n\nBody.\n")
      assert Loader.parse!(path).id == "terms"
    end

    test "subtitle and updated_at default to empty strings" do
      path = write_page("minimal", "---\ntitle: Minimal\n---\n\nBody.\n")
      page = Loader.parse!(path)
      assert page.subtitle == ""
      assert page.updated_at == ""
    end

    test "raises when frontmatter is missing" do
      path = write_page("bare", "# Just a markdown file\n")

      assert_raise RuntimeError, ~r/missing YAML frontmatter/, fn ->
        Loader.parse!(path)
      end
    end

    test "raises when title is missing" do
      path = write_page("no_title", "---\nsubtitle: No title here\n---\n\nBody.\n")

      assert_raise RuntimeError, ~r/missing required field: title/, fn ->
        Loader.parse!(path)
      end
    end
  end
end
