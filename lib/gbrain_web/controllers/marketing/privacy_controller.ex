defmodule GBrainWeb.Marketing.PrivacyController do
  @moduledoc """
  Legacy `/privacy` URL — kept around so older links / shared
  screenshots / search-engine results don't break. 301 redirects to
  `/trust/privacy`, which is where the document actually lives now.
  """

  use GBrainWeb, :controller

  def show(conn, _params) do
    conn
    |> put_status(:moved_permanently)
    |> redirect(to: ~p"/trust/privacy")
  end
end
