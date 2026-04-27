defmodule GBrainWeb.Marketing.PrivacyController do
  @moduledoc """
  Renders the `/privacy` page from `priv/content/privacy.md`. Plain
  controller — no LiveView, no realtime state. Content comes straight
  from the markdown file, baked into the binary at compile time.
  """

  use GBrainWeb, :controller

  alias GBrain.Content

  def show(conn, _params) do
    case Content.get("privacy") do
      nil ->
        conn
        |> put_status(:not_found)
        |> put_view(GBrainWeb.ErrorHTML)
        |> render("404.html")

      page ->
        render(conn, :show, page: page, page_title: page.title)
    end
  end
end
