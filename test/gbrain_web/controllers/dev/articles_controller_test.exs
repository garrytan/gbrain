defmodule GBrainWeb.Dev.ArticlesControllerTest do
  @moduledoc """
  Covers the dev-only article editor.

  Routes only mount when `:dev_routes` is true at compile time, which
  isn't set in `:test`, so we exercise the controller actions
  directly (same pattern as DevControllerTest). `DevOnly.ensure!/0`
  is gated on app env, which we flip here.

  Test files are written to the real `priv/content/articles/` (the
  controller's hardcoded root) under unique `test-…` slugs and
  cleaned up in `on_exit`. Collisions are made impossible by
  `System.unique_integer/1`.
  """

  use GBrainWeb.ConnCase, async: false

  alias GBrainWeb.Dev.ArticlesController

  @articles_root "priv/content/articles"

  setup do
    original = Application.get_env(:gbrain, :dev_routes)
    Application.put_env(:gbrain, :dev_routes, true)

    on_exit(fn ->
      if original == nil,
        do: Application.delete_env(:gbrain, :dev_routes),
        else: Application.put_env(:gbrain, :dev_routes, original)
    end)

    slug = "test-#{System.unique_integer([:positive])}"
    path = Path.join([File.cwd!(), @articles_root, slug <> ".md"])

    on_exit(fn -> File.rm(path) end)

    {:ok, slug: slug, path: path}
  end

  defp build_conn_with_session do
    Phoenix.ConnTest.build_conn()
    |> Phoenix.ConnTest.init_test_session(%{})
    |> Plug.Conn.fetch_query_params()
    |> Phoenix.Controller.put_format("html")
    |> Phoenix.Controller.fetch_flash()
  end

  describe "create/2" do
    test "writes a well-formed markdown file and redirects to edit", %{slug: slug, path: path} do
      conn =
        build_conn_with_session()
        |> ArticlesController.create(%{
          "article" => %{
            "title" => "Hello",
            "slug" => slug,
            "subtitle" => "A test post",
            "author" => "Tester",
            "published_at" => "2026-05-15",
            "body" => "## Heading\n\nBody text."
          }
        })

      assert redirected_to(conn) =~ "/dev/articles/#{slug}/edit"
      assert File.exists?(path)

      contents = File.read!(path)
      assert contents =~ "title: Hello"
      assert contents =~ "subtitle: A test post"
      assert contents =~ "author: Tester"
      assert contents =~ "published_at: 2026-05-15"
      assert contents =~ "## Heading"
      assert String.starts_with?(contents, "---\n")
    end

    test "auto-generates the slug from the title when omitted", %{} do
      unique = System.unique_integer([:positive])
      title = "Roses are red #{unique}"
      slug = "roses-are-red-#{unique}"
      path = Path.join([File.cwd!(), @articles_root, slug <> ".md"])
      on_exit(fn -> File.rm(path) end)

      conn =
        build_conn_with_session()
        |> ArticlesController.create(%{
          "article" => %{
            "title" => title,
            "slug" => "",
            "body" => "x"
          }
        })

      assert redirected_to(conn) == "/dev/articles/#{slug}/edit"
      assert File.exists?(path)
    end

    test "rejects an invalid slug without writing", %{} do
      bad_slug = "Has Spaces"
      path = Path.join([File.cwd!(), @articles_root, bad_slug <> ".md"])

      conn =
        build_conn_with_session()
        |> ArticlesController.create(%{
          "article" => %{"title" => "x", "slug" => bad_slug, "body" => ""}
        })

      assert html_response(conn, 200) =~ "lowercase letters"
      refute File.exists?(path)
    end

    test "path-traversal slug is rejected by the regex", %{} do
      conn =
        build_conn_with_session()
        |> ArticlesController.create(%{
          "article" => %{"title" => "x", "slug" => "../escape", "body" => ""}
        })

      assert html_response(conn, 200) =~ "lowercase letters"
      refute File.exists?(Path.join([File.cwd!(), @articles_root, "../escape.md"]))
    end

    test "rejects a duplicate slug", %{slug: slug, path: path} do
      File.write!(path, "---\ntitle: existing\n---\n\nbody\n")

      conn =
        build_conn_with_session()
        |> ArticlesController.create(%{
          "article" => %{"title" => "Other", "slug" => slug, "body" => "new body"}
        })

      assert html_response(conn, 200) =~ "already exists"
      # Original content preserved.
      assert File.read!(path) =~ "title: existing"
    end

    test "raises ProductionLeakError when :dev_routes is off", %{slug: slug} do
      Application.put_env(:gbrain, :dev_routes, false)

      assert_raise GBrainWeb.DevOnly.ProductionLeakError, fn ->
        build_conn_with_session()
        |> ArticlesController.create(%{
          "article" => %{"title" => "x", "slug" => slug, "body" => ""}
        })
      end
    end
  end

  describe "edit/2" do
    test "renders the form populated from disk", %{slug: slug, path: path} do
      File.write!(path, """
      ---
      title: From disk
      subtitle: Loaded fresh
      author: Tester
      published_at: 2026-05-14
      ---

      Body of the post.
      """)

      conn = ArticlesController.edit(build_conn_with_session(), %{"slug" => slug})

      body = html_response(conn, 200)
      assert body =~ "From disk"
      assert body =~ "Loaded fresh"
      assert body =~ "Tester"
      assert body =~ "2026-05-14"
      assert body =~ "Body of the post."
    end

    test "404s when the file is missing", %{slug: slug} do
      conn = ArticlesController.edit(build_conn_with_session(), %{"slug" => slug})

      assert conn.status == 404
    end

    test "404s on an invalid slug", %{} do
      conn = ArticlesController.edit(build_conn_with_session(), %{"slug" => "bad slug"})

      assert conn.status == 404
    end
  end

  describe "update/2" do
    test "rewrites the file on disk", %{slug: slug, path: path} do
      File.write!(path, "---\ntitle: Old\n---\n\nold body\n")

      conn =
        ArticlesController.update(build_conn_with_session(), %{
          "slug" => slug,
          "article" => %{
            "title" => "New title",
            "subtitle" => "",
            "author" => "Tester",
            "published_at" => "",
            "body" => "fresh body"
          }
        })

      assert redirected_to(conn) == "/dev/articles/#{slug}/edit"

      contents = File.read!(path)
      assert contents =~ "title: New title"
      assert contents =~ "fresh body"
      refute contents =~ "Old"
    end

    test "404s when the slug points at a missing file", %{slug: slug} do
      conn =
        ArticlesController.update(build_conn_with_session(), %{
          "slug" => slug,
          "article" => %{"title" => "x", "body" => "x"}
        })

      assert conn.status == 404
    end
  end

  describe "index/2" do
    test "renders 200 and the New post button", %{} do
      conn = ArticlesController.index(build_conn_with_session(), %{})
      body = html_response(conn, 200)
      assert body =~ "New post"
      assert body =~ "Articles"
    end
  end
end
