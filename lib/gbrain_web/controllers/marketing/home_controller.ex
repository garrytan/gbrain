defmodule GBrainWeb.Marketing.HomeController do
  @moduledoc """
  The public landing page.

  Two routes feed the same template, with auth-aware redirects so each
  audience lands somewhere useful by default:

    * `GET /`     — anonymous: render the landing.
                    Signed-in: redirect to `/workspace` (their app).
                    A signed-in user typing the bare domain wants
                    "take me in," not "show me marketing."

    * `GET /home` — anonymous: redirect to `/` (canonical landing URL).
                    Signed-in: render the landing. This is how a
                    signed-in user revisits the marketing page; if
                    they share that URL with someone signed-out, the
                    redirect normalizes to `/` for them.

  All "home" links in signed-in surfaces point to `/home` so the
  signed-in user sees marketing; anonymous links keep using `/`.
  """

  use GBrainWeb, :controller

  alias GBrain.Abilities

  def index(conn, _params) do
    if conn.assigns[:current_user] do
      redirect(conn, to: "/workspace")
    else
      render_landing(conn)
    end
  end

  def home(conn, _params) do
    if conn.assigns[:current_user] do
      render_landing(conn)
    else
      redirect(conn, to: "/")
    end
  end

  defp render_landing(conn) do
    render(conn, :index,
      ability_groups: Abilities.team_by_category(),
      current_user: conn.assigns[:current_user],
      page_title: "gbrain"
    )
  end
end
