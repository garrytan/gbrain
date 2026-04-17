defmodule GStack.Abilities.LoaderTest do
  use ExUnit.Case, async: true

  alias GStack.Abilities.Loader

  @tmp_root Path.join(System.tmp_dir!(), "gstack-loader-test")

  setup do
    File.rm_rf!(@tmp_root)
    File.mkdir_p!(@tmp_root)
    on_exit(fn -> File.rm_rf!(@tmp_root) end)
    :ok
  end

  defp write_ability(slug, contents) do
    dir = Path.join(@tmp_root, slug)
    File.mkdir_p!(dir)
    path = Path.join(dir, "ability.md")
    File.write!(path, contents)
    path
  end

  describe "parse!/1" do
    test "parses a typical ability.md with frontmatter and body" do
      path =
        write_ability("people_notes", """
        ---
        title: Keep notes on everyone you talk to
        subtitle: Never forget a name.
        tagline: Your inbox, read between the lines.
        ornament: "❧"
        time_to_first_value: a few minutes
        required_channels:
          - gmail
          - calendar
        ---

        # Your brain, quietly taking notes

        Long form body goes here.
        """)

      ability = Loader.parse!(path)

      assert ability.id == "people_notes"
      assert ability.title == "Keep notes on everyone you talk to"
      assert ability.subtitle == "Never forget a name."
      assert ability.tagline == "Your inbox, read between the lines."
      assert ability.ornament == "❧"
      assert ability.time_to_first_value == "a few minutes"
      assert ability.required_channels == ["gmail", "calendar"]
      assert ability.body_md =~ "quietly taking notes"
      assert ability.body_html =~ "<h1>"
      assert ability.body_html =~ "Long form body"
      assert ability.source_path == path
    end

    test "handles inline list syntax for required_channels" do
      path =
        write_ability("inline", """
        ---
        title: Inline
        required_channels: [gmail, slack]
        ---

        Body.
        """)

      ability = Loader.parse!(path)
      assert ability.required_channels == ["gmail", "slack"]
    end

    test "tagline defaults to subtitle when absent" do
      path =
        write_ability("defaults", """
        ---
        title: Defaults
        subtitle: A useful subtitle.
        ---

        Body.
        """)

      ability = Loader.parse!(path)
      assert ability.tagline == "A useful subtitle."
    end

    test "ornament has a default" do
      path =
        write_ability("no_ornament", """
        ---
        title: No Ornament
        ---

        Body.
        """)

      ability = Loader.parse!(path)
      assert ability.ornament != ""
    end

    test "required_channels defaults to []" do
      path =
        write_ability("no_deps", """
        ---
        title: Zero Deps
        ---

        Body.
        """)

      ability = Loader.parse!(path)
      assert ability.required_channels == []
    end

    test "derives id from the parent folder name" do
      path =
        write_ability("my-custom-slug", """
        ---
        title: Custom
        ---

        Body.
        """)

      assert Loader.parse!(path).id == "my-custom-slug"
    end

    test "raises when frontmatter is missing" do
      path =
        write_ability("no_frontmatter", """
        # Just a markdown file

        No frontmatter here.
        """)

      assert_raise RuntimeError, ~r/missing YAML frontmatter/, fn ->
        Loader.parse!(path)
      end
    end

    test "raises when the required `title` field is missing" do
      path =
        write_ability("no_title", """
        ---
        subtitle: Just a subtitle.
        ---

        Body.
        """)

      assert_raise RuntimeError, ~r/missing required field: title/, fn ->
        Loader.parse!(path)
      end
    end

    test "accepts empty body" do
      path =
        write_ability("empty_body", """
        ---
        title: Empty
        ---

        """)

      ability = Loader.parse!(path)
      assert ability.body_md == ""
      assert ability.body_html == ""
    end
  end
end
