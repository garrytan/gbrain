defmodule GBrainWeb.MinistryRedirectController do
  @moduledoc """
  Permanent (301) redirects from the legacy `/admin/*` URL space to
  `/ministry/*`. Operator bookmarks, CLAUDE.md links, and any other
  historical links keep working.

  The destination still gates on `:require_admin`, so this doesn't
  leak access — only the URL itself. The URL space being publicly
  discoverable is fine; the contents aren't.
  """

  use GBrainWeb, :controller

  def root(conn, _params) do
    conn
    |> put_status(:moved_permanently)
    |> redirect(to: ~p"/ministry")
    |> halt()
  end

  def path(conn, %{"path" => path_segments}) do
    suffix = "/" <> Enum.join(path_segments, "/")
    query = if conn.query_string == "", do: "", else: "?" <> conn.query_string

    conn
    |> put_status(:moved_permanently)
    |> redirect(to: "/ministry" <> suffix <> query)
    |> halt()
  end
end
