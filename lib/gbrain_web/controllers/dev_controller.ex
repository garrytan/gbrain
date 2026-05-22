defmodule GBrainWeb.DevController do
  @moduledoc """
  Dev console at `/dev`. Sign in as any user without going through
  Google OAuth. Creates the user on the fly if missing, then runs the
  same `Orgs.ensure_default_for/1` the prod sign-in path uses (so
  domain-based auto-join behaves identically).

  The whole controller — page + login + logout — is mounted **only when
  `:dev_routes` is true** (see router). In any other build the routes
  literally don't exist; no runtime check needed.

  Deliberately uses `Phoenix.Controller` directly instead of
  `use GBrainWeb, :controller` so the implementation doesn't pull
  `verified_routes` and join the existing web-module cycle.
  """
  use Phoenix.Controller, formats: [:html, :json]
  import Plug.Conn

  alias GBrain.{Accounts, Orgs}
  alias GBrainWeb.Auth.SessionCookie

  @doc """
  Lightweight user list for the cmd+K identity-switcher. Returned as
  JSON so the palette JS can fetch it lazily — embedding the list
  in every page render would make the cookie-attached payload bigger
  for no reason.
  """
  def users_json(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    users =
      Accounts.list_users()
      |> Enum.map(fn u -> %{id: u.id, email: u.email, name: u.name} end)

    json(conn, %{users: users})
  end

  def index(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    conn
    |> assign(:users, Accounts.list_users())
    |> assign(:branch, GBrainWeb.DevInfo.git_branch())
    |> assign(:workspace, GBrainWeb.DevInfo.workspace_name())
    |> assign(:docs, list_docs())
    |> put_view(GBrainWeb.DevHTML)
    |> render(:index)
  end

  @doc """
  Render a markdown file from the repo root (CLAUDE.md, PLAN.md,
  docs/**/*.md) as HTML. The path comes from `*path` in the route,
  so `:path` is a list of segments. We rebuild the relative path,
  whitelist-validate it against `list_docs/0`, then read + render.

  No path-traversal risk: anything outside the whitelisted set
  404s before File.read/1 ever runs.
  """
  def show_doc(conn, %{"path" => segments}) when is_list(segments) do
    GBrainWeb.DevOnly.ensure!()

    rel = Path.join(segments)

    if rel in Enum.map(list_docs(), & &1.rel) do
      body = rel |> File.read!() |> render_markdown()

      conn
      |> assign(:doc_path, rel)
      |> assign(:doc_html, body)
      |> put_view(GBrainWeb.DevHTML)
      |> render(:show_doc)
    else
      conn
      |> put_flash(:error, "No such doc: #{rel}")
      |> redirect(to: "/dev")
    end
  end

  def login(conn, %{"email" => email}) when is_binary(email) and email != "" do
    GBrainWeb.DevOnly.ensure!()

    user = Accounts.find_or_create_user_by_email!(email)
    {:ok, _org} = Orgs.ensure_default_for(user)

    conn
    |> SessionCookie.sign_in(user)
    |> put_flash(:info, "Signed in as #{user.email}")
    |> redirect(to: "/")
  end

  def login(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    conn
    |> put_flash(:error, "Pick a user first.")
    |> redirect(to: "/dev")
  end

  def logout(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    conn
    |> SessionCookie.sign_out_all()
    |> redirect(to: "/dev")
  end

  @doc """
  Flip the signed-in user's role on their current org. Dev-only — the
  toolbar's role dropdown posts here so we can flip between admin and
  member without seeding fresh users.
  """
  def set_role(conn, %{"role" => role_str}) when role_str in ["admin", "member"] do
    role = String.to_existing_atom(role_str)
    user = conn.assigns[:current_user]
    org = conn.assigns[:current_org]

    cond do
      is_nil(user) or is_nil(org) ->
        conn
        |> put_flash(:error, "set-role needs a signed-in user with an org")
        |> redirect(to: redirect_target(conn))

      true ->
        case Orgs.set_role(org, user, role) do
          {:ok, _} ->
            conn
            |> put_flash(:info, "#{user.email} is now #{role} of #{org.name}")
            |> redirect(to: redirect_target(conn))

          {:error, reason} ->
            conn
            |> put_flash(:error, "couldn't set role: #{inspect(reason)}")
            |> redirect(to: redirect_target(conn))
        end
    end
  end

  def set_role(conn, _params) do
    conn
    |> put_flash(:error, "role param must be 'admin' or 'member'")
    |> redirect(to: redirect_target(conn))
  end

  @doc """
  Flip the session flag that controls whether the dev status bar is
  rendered at the top of every page. Off by default; the cmd+K
  palette ("Toggle dev toolbar") is the only way to flip it. Lives
  in the session — server-side, no flicker, no localStorage.
  """
  def toggle_toolbar(conn, _params) do
    GBrainWeb.DevOnly.ensure!()

    new_value = !(get_session(conn, :dev_toolbar_shown) == true)

    conn
    |> put_session(:dev_toolbar_shown, new_value)
    |> redirect(to: redirect_target(conn))
  end

  defp redirect_target(conn) do
    case get_req_header(conn, "referer") do
      [ref | _] -> URI.parse(ref).path || "/"
      _ -> "/"
    end
  end

  # Whitelist of doc paths that /dev/docs/* can serve. Built fresh per
  # request because the dev workflow is "edit a markdown file, refresh"
  # — caching would mean a stale list until restart. Two roots:
  #
  #   * top-level guides we want above the fold (CLAUDE.md, PLAN.md)
  #   * everything under docs/ (recursive — runbooks/, plans/, …)
  #
  # Each entry is %{rel, group, title} where:
  #   - rel:   relative path from the repo root (whitelist key)
  #   - group: section heading on /dev (so the template doesn't have
  #            to redo the bucketing)
  #   - title: display string — the heading line of the file's H1 if
  #            present, else the basename
  defp list_docs do
    top = ["CLAUDE.md", "PLAN.md"] |> Enum.filter(&File.exists?/1)

    nested =
      case File.ls("docs") do
        {:ok, _} -> walk_md("docs")
        _ -> []
      end

    (top ++ Enum.sort(nested))
    |> Enum.map(fn rel ->
      %{rel: rel, group: group_for(rel), title: doc_title(rel)}
    end)
  end

  defp walk_md(dir) do
    case File.ls(dir) do
      {:ok, entries} ->
        Enum.flat_map(entries, fn entry ->
          full = Path.join(dir, entry)

          cond do
            File.dir?(full) -> walk_md(full)
            String.ends_with?(entry, ".md") -> [full]
            true -> []
          end
        end)

      _ ->
        []
    end
  end

  defp group_for("CLAUDE.md"), do: "Top"
  defp group_for("PLAN.md"), do: "Top"
  defp group_for("docs/runbooks/" <> _), do: "Runbooks"
  defp group_for("docs/plans/" <> _), do: "Plans"
  defp group_for("docs/" <> _), do: "Docs"
  defp group_for(_), do: "Other"

  defp doc_title(rel) do
    rel
    |> File.stream!(:line)
    |> Enum.find_value(fn line ->
      case Regex.run(~r/^#\s+(.+?)\s*$/, line) do
        [_, title] -> String.trim(title)
        _ -> nil
      end
    end) || Path.basename(rel)
  end

  defp render_markdown(md) do
    case Earmark.as_html(md) do
      {:ok, html, _warnings} -> html
      {:error, html, _warnings} -> html
    end
  end
end
