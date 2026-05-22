defmodule GBrainWeb.Dev.AssumeController do
  @moduledoc """
  Handles `/dev/assume/:token/visit/*path` — a staging affordance
  that lets an operator paste a minted token-bearing URL into a
  browser, get signed in as the embedded user, and land at the
  embedded path.

  See `GBrain.Accounts.AssumeToken` for the token model
  (Phoenix.Token + single-use redemption table). See
  `Mix.Tasks.Gbrain.Assume.Mint` for the mint side.

  ## Runtime gate

  The route is wired up in every build, but this controller refuses
  with 404 unless `Application.get_env(:gbrain, :assume_routes_enabled,
  false)` is true. Production's runtime config doesn't set the flag;
  staging's does.

  Even if the route were reachable on production, tokens won't
  verify cross-environment (they're signed with the endpoint's
  per-target `secret_key_base`).
  """

  use GBrainWeb, :controller

  require Logger

  alias GBrain.Accounts
  alias GBrain.Accounts.AssumeToken
  alias GBrainWeb.Auth.SessionCookie

  def visit(conn, %{"token" => token} = params) do
    unless enabled?() do
      conn
      |> send_resp(404, "")
      |> halt()
    else
      path = Map.get(params, "path", []) |> Enum.join("/")
      target = "/" <> path

      case AssumeToken.claim(token) do
        {:ok, user_id} ->
          case Accounts.get_user(user_id) do
            nil ->
              Logger.warning(
                "[dev/assume] token claimed but user_id=#{user_id} not found — refusing"
              )

              conn
              |> clear_session()
              |> put_flash(:error, "That assume-token's user no longer exists.")
              |> redirect(to: "/")

            user ->
              Logger.info(
                "[dev/assume] assumed user=#{user.email} id=#{user.id} target=#{inspect(target)}"
              )

              conn
              |> clear_session()
              |> SessionCookie.sign_in(user)
              |> redirect(to: target)
          end

        {:error, :already_redeemed} ->
          conn
          |> put_flash(:error, "That assume-token was already used. Mint a fresh one.")
          |> redirect(to: "/")

        {:error, :expired} ->
          conn
          |> put_flash(:error, "That assume-token has expired. Mint a fresh one.")
          |> redirect(to: "/")

        {:error, :not_found} ->
          # Bad signature, tampered, or wrong target — all the same to
          # the caller. Don't disclose which.
          conn
          |> send_resp(404, "")
          |> halt()
      end
    end
  end

  defp enabled?, do: Application.get_env(:gbrain, :assume_routes_enabled, false)
end
