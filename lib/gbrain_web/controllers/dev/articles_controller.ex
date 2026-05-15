defmodule GBrainWeb.Dev.ArticlesController do
  @moduledoc """
  Dev-only article editor at `/dev/articles`. Reads + writes
  `priv/content/articles/*.md` directly on disk. The list of articles,
  the new-post form, and the per-article edit form all live here.

  Gating:

    - Routes only mount when `:dev_routes` is true (compile-time).
    - Every action calls `GBrainWeb.DevOnly.ensure!/0` (runtime
      tripwire — see that module).

  ## Sitepress reload story

  `GBrain.Articles` declares each existing markdown file as an
  `@external_resource` at compile time. Editing one of those files
  triggers Phoenix's code reloader the next request, no help needed
  here.

  Brand-new files weren't in the wildcard when the module compiled,
  so they're invisible until something *else* forces a recompile. We
  `File.touch!/1` `lib/gbrain/articles.ex` after every write — the
  next request sees `articles.ex` newer than its beam and recompiles
  it, which re-runs `Path.wildcard/1` and picks up the new file.
  """

  use GBrainWeb, :controller

  @articles_root "priv/content/articles"
  @site_module_path "lib/gbrain/articles.ex"
  @slug_regex ~r/\A[a-z0-9][a-z0-9-]*\z/

  def index(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    {published, drafts} =
      GBrain.Articles.pages()
      |> Enum.filter(&(&1.kind == :markdown))
      |> Enum.split_with(fn p -> p.published_at not in [nil, ""] end)

    conn
    |> assign(:page_title, "Dev · Articles")
    |> assign(:published, Enum.sort_by(published, & &1.published_at, :desc))
    |> assign(:drafts, Enum.sort_by(drafts, & &1.slug))
    |> put_view(GBrainWeb.Dev.ArticlesHTML)
    |> render(:index)
  end

  def new(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    today = Date.utc_today() |> Date.to_iso8601()

    conn
    |> assign(:page_title, "Dev · New article")
    |> assign(:mode, :new)
    |> assign(:form, default_form(today))
    |> assign(:errors, %{})
    |> put_view(GBrainWeb.Dev.ArticlesHTML)
    |> render(:new)
  end

  def create(conn, %{"article" => params}) do
    GBrainWeb.DevOnly.ensure!()

    form = normalize_form(params)

    case validate(form, :new) do
      {:ok, slug} ->
        if File.exists?(path_for!(slug)) do
          render_form(conn, :new, form, %{slug: "an article with this slug already exists"})
        else
          write_article!(slug, form)
          touch_site_module()

          conn
          |> put_flash(:info, "Article created.")
          |> redirect(to: "/dev/articles/" <> slug <> "/edit")
        end

      {:error, errors} ->
        render_form(conn, :new, form, errors)
    end
  end

  def edit(conn, %{"slug" => slug}) do
    GBrainWeb.DevOnly.ensure!()

    # Read the file directly rather than via `GBrain.Articles.get/1` — the
    # Sitepress index is a compile-time snapshot, so a freshly-created
    # post wouldn't show up until the next recompile. Disk is the source
    # of truth for the editor.
    with :ok <- ensure_slug(slug),
         path = path_for!(slug),
         true <- File.exists?(path),
         {:ok, form} <- load_form(path, slug) do
      conn
      |> assign(:page_title, "Dev · #{form.title}")
      |> assign(:mode, :edit)
      |> assign(:slug, slug)
      |> assign(:form, form)
      |> assign(:errors, %{})
      |> put_view(GBrainWeb.Dev.ArticlesHTML)
      |> render(:edit)
    else
      _ -> not_found(conn)
    end
  end

  defp load_form(path, slug) do
    with {:ok, raw} <- File.read(path) do
      {frontmatter, body} = Sitepress.Markdown.parse!(path, raw)

      {:ok,
       %{
         title: Map.get(frontmatter, "title", ""),
         slug: slug,
         subtitle: Map.get(frontmatter, "subtitle", ""),
         author: Map.get(frontmatter, "author", ""),
         published_at: Map.get(frontmatter, "published_at", ""),
         body: body
       }}
    end
  end

  def update(conn, %{"slug" => slug, "article" => params}) do
    GBrainWeb.DevOnly.ensure!()

    form = normalize_form(params)

    with :ok <- ensure_slug(slug),
         true <- File.exists?(path_for!(slug)),
         {:ok, _} <- validate(form, :edit) do
      write_article!(slug, form)
      touch_site_module()

      conn
      |> put_flash(:info, "Saved.")
      |> redirect(to: "/dev/articles/#{slug}/edit")
    else
      {:error, errors} ->
        conn
        |> assign(:page_title, "Dev · #{form.title}")
        |> assign(:mode, :edit)
        |> assign(:slug, slug)
        |> assign(:form, form)
        |> assign(:errors, errors)
        |> put_view(GBrainWeb.Dev.ArticlesHTML)
        |> render(:edit)

      _ ->
        not_found(conn)
    end
  end

  # ── helpers ──────────────────────────────────────────────────────

  defp render_form(conn, mode, form, errors) do
    conn
    |> assign(:page_title, "Dev · #{if mode == :new, do: "New article", else: form.title}")
    |> assign(:mode, mode)
    |> assign(:form, form)
    |> assign(:errors, errors)
    |> put_view(GBrainWeb.Dev.ArticlesHTML)
    |> render(mode)
  end

  defp default_form(today) do
    %{
      title: "",
      slug: "",
      subtitle: "",
      author: "",
      published_at: today,
      body: ""
    }
  end

  defp normalize_form(params) do
    get = fn key -> params |> Map.get(key, "") |> to_string() |> String.trim() end

    %{
      title: get.("title"),
      slug: get.("slug") |> slugify_if_blank(get.("title")),
      subtitle: get.("subtitle"),
      author: get.("author"),
      published_at: get.("published_at"),
      # Bodies keep their original newlines; only trim trailing whitespace.
      body: params |> Map.get("body", "") |> to_string() |> String.trim_trailing()
    }
  end

  defp slugify_if_blank("", title), do: slugify(title)
  defp slugify_if_blank(slug, _), do: slug

  defp slugify(title) do
    title
    |> String.downcase()
    |> String.replace(~r/[^a-z0-9]+/, "-")
    |> String.trim("-")
  end

  defp validate(form, mode) do
    errors =
      %{}
      |> validate_required(form, :title, "is required")
      |> validate_required(form, :slug, "is required")
      |> validate_slug(form)
      |> validate_published_at(form)
      |> Map.delete(:_)

    if errors == %{} do
      {:ok, form.slug}
    else
      _ = mode
      {:error, errors}
    end
  end

  defp validate_required(errors, form, field, msg) do
    if Map.get(form, field) in [nil, ""], do: Map.put(errors, field, msg), else: errors
  end

  defp validate_slug(errors, %{slug: slug}) when is_binary(slug) and slug != "" do
    if String.match?(slug, @slug_regex) do
      errors
    else
      Map.put(errors, :slug, "must be lowercase letters, digits, and hyphens")
    end
  end

  defp validate_slug(errors, _), do: errors

  defp validate_published_at(errors, %{published_at: ""}), do: errors

  defp validate_published_at(errors, %{published_at: value}) do
    case Date.from_iso8601(value) do
      {:ok, _} -> errors
      _ -> Map.put(errors, :published_at, "must be YYYY-MM-DD (or empty for draft)")
    end
  end

  defp ensure_slug(slug) do
    if is_binary(slug) and String.match?(slug, @slug_regex), do: :ok, else: :error
  end

  defp path_for!(slug) do
    unless String.match?(slug, @slug_regex), do: raise("invalid slug: #{inspect(slug)}")
    Path.join([File.cwd!(), @articles_root, slug <> ".md"])
  end

  defp write_article!(slug, form) do
    path = path_for!(slug)
    File.mkdir_p!(Path.dirname(path))
    File.write!(path, render_md(form))
  end

  defp render_md(form) do
    frontmatter =
      [
        {"title", form.title},
        {"subtitle", form.subtitle},
        {"author", form.author},
        {"published_at", form.published_at}
      ]
      |> Enum.reject(fn {_, v} -> v in [nil, ""] end)
      # Frontmatter is one key/value per line — strip any newlines
      # callers smuggled in so we don't break the YAML subset parser.
      |> Enum.map(fn {k, v} -> "#{k}: #{String.replace(v, "\n", " ")}" end)
      |> Enum.join("\n")

    "---\n#{frontmatter}\n---\n\n#{form.body}\n"
  end

  defp touch_site_module do
    path = Path.join(File.cwd!(), @site_module_path)
    if File.exists?(path), do: File.touch!(path)
  end

  defp not_found(conn) do
    conn
    |> put_status(:not_found)
    |> put_view(GBrainWeb.ErrorHTML)
    |> render("404.html")
  end
end
