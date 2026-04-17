defmodule GStackWeb.CheckoutController do
  @moduledoc """
  Creates a Stripe Checkout Session and redirects the user to Stripe's
  hosted payment page. The brain tier's price is ensured to exist in
  Stripe (created on first use via lookup_key) before the session is
  created.

  After payment, Stripe redirects to /checkout/success with the session
  id. The webhook (Phase 6) handles provisioning — the success page is
  just a "hang tight" confirmation.
  """

  use GStackWeb, :controller

  alias GStack.{Brains, Billing.Stripe}

  def create(conn, %{"brain" => brain_id} = params) do
    ability = params["ability"] || ""

    case Brains.get(brain_id) do
      nil ->
        conn
        |> put_flash(:error, "Unknown brain tier.")
        |> redirect(to: ~p"/")

      brain ->
        with {:ok, price_id} <- Stripe.ensure_price(brain),
             {:ok, %{url: url}} <-
               Stripe.create_checkout_session(price_id,
                 success_url: GStackWeb.Endpoint.url() <> ~p"/checkout/success?session_id={CHECKOUT_SESSION_ID}",
                 cancel_url: GStackWeb.Endpoint.url() <> cancel_url(ability),
                 client_reference_id: client_ref(conn, ability)
               ) do
          redirect(conn, external: url)
        else
          {:error, reason} ->
            conn
            |> put_flash(:error, "Couldn't start checkout: #{reason}")
            |> redirect(to: cancel_url(ability))
        end
    end
  end

  def success(conn, _params) do
    render(conn, :success, page_title: "You're in")
  end

  defp cancel_url(""), do: ~p"/"
  defp cancel_url(ability), do: ~p"/abilities/#{ability}/setup"

  defp client_ref(conn, ability) do
    user_id = get_session(conn, :user_id) || ""
    "#{user_id}:#{ability}"
  end
end
