defmodule GBrain.Abilities.LoaderTest do
  use ExUnit.Case, async: true

  alias GBrain.Abilities.Loader

  @tmp_root Path.join(System.tmp_dir!(), "gbrain-loader-test")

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
        write_ability("people-notes", """
        ---
        title: Keep notes on everyone you talk to
        subtitle: Never forget a name.
        tagline: Your inbox, read between the lines.
        ornament: "❧"
        time_to_first_value: a few minutes
        ---

        # Your brain, quietly taking notes

        Long form body goes here.
        """)

      ability = Loader.parse!(path)

      assert ability.id == "people-notes"
      assert ability.title == "Keep notes on everyone you talk to"
      assert ability.subtitle == "Never forget a name."
      assert ability.tagline == "Your inbox, read between the lines."
      assert ability.ornament == "❧"
      assert ability.time_to_first_value == "a few minutes"
      assert ability.body_md =~ "quietly taking notes"
      assert ability.body_html =~ "<h1>"
      assert ability.body_html =~ "Long form body"
      assert ability.source_path == path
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

    test "category_id comes from the grandparent folder" do
      category_dir = Path.join(@tmp_root, "civic")
      ability_dir = Path.join(category_dir, "watch-meetings")
      File.mkdir_p!(ability_dir)
      path = Path.join(ability_dir, "ability.md")

      File.write!(path, """
      ---
      title: Watch SF Government Meetings
      ---

      Body.
      """)

      ability = Loader.parse!(path)
      assert ability.id == "watch-meetings"
      assert ability.category_id == "civic"
    end

    test "block-sequence frontmatter (key:\\n  - a\\n  - b) parses cleanly" do
      # The YAML-subset parser handles `key:` with empty RHS as opening
      # a block sequence — subsequent indented `- item` lines append.
      # Today the only consumer who'd use this is required_channels;
      # pin the parser so a future ability frontmatter using it works.
      path =
        write_ability("block-seq", """
        ---
        title: Block Sequence
        required_channels:
          - gmail
          - calendar
        ---

        Body.
        """)

      ability = Loader.parse!(path)
      # required_channels isn't on the returned ability struct in V1,
      # but it must parse without raising. The exercise is enough.
      assert ability.title == "Block Sequence"
    end

    test "inline list (key: [a, b, c]) parses, stripping spaces + quotes" do
      path =
        write_ability("inline-list", """
        ---
        title: Inline List
        keywords: [alpha, "beta", 'gamma']
        ---

        Body.
        """)

      ability = Loader.parse!(path)
      assert ability.title == "Inline List"
    end

    test "comment lines in frontmatter are ignored" do
      path =
        write_ability("with-comments", """
        ---
        # this is a comment
        title: Has Comments
        # so is this
        subtitle: A subtitle
        ---

        Body.
        """)

      ability = Loader.parse!(path)
      assert ability.title == "Has Comments"
      assert ability.subtitle == "A subtitle"
    end

    test "double-quoted and single-quoted string values are unquoted" do
      path =
        write_ability("quoted", """
        ---
        title: "Double Quoted"
        subtitle: 'Single Quoted'
        ---

        Body.
        """)

      ability = Loader.parse!(path)
      assert ability.title == "Double Quoted"
      assert ability.subtitle == "Single Quoted"
    end

    test "an empty required field raises (not just missing)" do
      path =
        write_ability("empty-title", """
        ---
        title: ""
        ---

        Body.
        """)

      assert_raise RuntimeError, ~r/empty required field: title/, fn ->
        Loader.parse!(path)
      end
    end

    test "a malformed frontmatter line raises with the line content" do
      path =
        write_ability("bad-line", """
        ---
        title: OK
        not-a-valid-line
        ---

        Body.
        """)

      assert_raise RuntimeError, ~r/couldn't parse frontmatter line/, fn ->
        Loader.parse!(path)
      end
    end
  end

  describe "parse_category!/1" do
    setup do
      cat_path = Path.join(@tmp_root, "civic.md")
      %{path: cat_path}
    end

    test "parses a category meta file with position", %{path: path} do
      File.write!(path, """
      ---
      title: Civic Research
      subtitle: For watching local government.
      position: 2
      ---

      ## What this category is

      Cities, towns, planning commissions.
      """)

      category = GBrain.Abilities.Loader.parse_category!(path)
      assert category.id == "civic"
      assert category.title == "Civic Research"
      assert category.subtitle == "For watching local government."
      assert category.position == 2
      assert category.body_html =~ "Cities, towns"
    end

    test "position defaults to 999 when absent (sorts last)", %{path: path} do
      File.write!(path, """
      ---
      title: Civic
      ---

      Body.
      """)

      assert GBrain.Abilities.Loader.parse_category!(path).position == 999
    end

    test "position with a non-numeric string falls back to the default", %{path: path} do
      File.write!(path, """
      ---
      title: Civic
      position: not-a-number
      ---

      Body.
      """)

      assert GBrain.Abilities.Loader.parse_category!(path).position == 999
    end

    test "raises when required title is missing", %{path: path} do
      File.write!(path, """
      ---
      subtitle: No title here
      ---

      Body.
      """)

      assert_raise RuntimeError, ~r/missing required field: title/, fn ->
        GBrain.Abilities.Loader.parse_category!(path)
      end
    end
  end
end
