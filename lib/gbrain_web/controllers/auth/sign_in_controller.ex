defmodule GBrainWeb.Auth.SignInController do
  @moduledoc """
  The canonical /sign-in page. Both Google and email options live here;
  every "you need to sign in" redirect across the app points here.
  """
  use GBrainWeb, :controller

  def show(conn, params) do
    if conn.assigns[:current_user] do
      # Already signed in — skip the form and forward to where they
      # were going (or the workspace home).
      target = sanitize_return_to(params["return_to"]) || ~p"/"
      redirect(conn, to: target)
    else
      render(conn, :show,
        layout: false,
        ability: params["ability"] || "",
        return_to: params["return_to"] || "",
        email: ""
      )
    end
  end

  defp sanitize_return_to(nil), do: nil
  defp sanitize_return_to(""), do: nil
  defp sanitize_return_to("//" <> _), do: nil

  defp sanitize_return_to("/" <> _ = path) do
    if String.contains?(path, ":"), do: nil, else: path
  end

  defp sanitize_return_to(_), do: nil
end
